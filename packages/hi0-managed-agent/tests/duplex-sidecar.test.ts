import assert from 'node:assert/strict';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { after, describe, it } from 'node:test';
import type { ManagedSessionEvent } from '@hi0/protocol';
import {
  classifyRunningInputIntent,
  createSqliteDurability,
  formatLiveExecutionSnapshot,
  GOOGLE_ROUTED_FAST_MODEL,
  GOOGLE_ROUTED_FRONTIER_MODEL,
  inferModelCapabilities,
  ManagedDuplexSidecar,
  ManagedFxDriver,
  ManagedSessionStore,
  openManagedSqliteDb,
  SqliteDurableWorld,
  type ManagedDuplexAudioEvent,
  type ManagedDuplexAudioTransport,
  type ManagedLiveExecutionSnapshot,
  type ManagedLiveToolActivitySnapshot,
  type ManagedPcmAudioFrame,
  type ManagedResolvedProviderConfig,
  type ManagedDriverEvent,
} from '../src/index.js';

// Valid 1x1 PNG base64
const TINY_STAGE_PNG_BASE64 =
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==';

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
    contentChunks?: string[];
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
  if (options.contentChunks && options.contentChunks.length > 0) {
    for (const part of options.contentChunks) {
      writeChunk({ content: part });
    }
  } else if (options.content) {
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

function extractFlatMessageText(body: Record<string, unknown>): {
  allText: string;
  hasImageUrl: boolean;
  hasTools: boolean;
} {
  const messages = Array.isArray(body.messages) ? body.messages : [];
  const textParts: string[] = [];
  let hasImageUrl = false;
  for (const m of messages) {
    if (!m || typeof m !== 'object') continue;
    const content = (m as { content?: unknown }).content;
    if (typeof content === 'string') {
      textParts.push(content);
    } else if (Array.isArray(content)) {
      for (const block of content) {
        if (!block || typeof block !== 'object') continue;
        const b = block as Record<string, unknown>;
        if (b.type === 'text' && typeof b.text === 'string') {
          textParts.push(b.text);
        } else if (b.type === 'image_url') {
          hasImageUrl = true;
        }
      }
    }
  }
  const tools = Array.isArray(body.tools) ? body.tools : [];
  return {
    allText: textParts.join('\n'),
    hasImageUrl,
    hasTools: tools.length > 0,
  };
}

describe('ManagedDuplexSidecar (Inkling/Skydive Text Duplex), turn.heartbeat, Intent Classifier, and Session Rename', () => {
  const cleanups: Array<() => Promise<void>> = [];

  after(async () => {
    while (cleanups.length > 0) {
      const fn = cleanups.pop();
      if (fn) await fn();
    }
  });

  it('classifies running input intents deterministically between sidecar ask and imperative steer', () => {
    // Pure status, inspection, and score questions -> 'ask'
    for (const q of [
      '做到哪了？',
      '现在什么情况',
      '目前多少分？',
      '进展怎么样了',
      '卡住了吗？',
      '画面里看到什么',
      'What is happening right now?',
      'status',
      'current progress',
      'how far along are we?',
      'Which phase is executing?',
      'What is the score on screen?',
    ]) {
      assert.equal(
        classifyRunningInputIntent(q),
        'ask',
        `Expected "${q}" to classify as "ask"`,
      );
    }

    // Imperative overrides & redirections (even with trailing question marks) -> 'steer'
    for (const s of [
      '改成深色主题',
      '停一下，换成纯 SVG 方案？',
      '不要用外部 CDN，直接内联样式',
      '顺便加上导出 CSV 按钮',
      'Can you switch to dark mode instead?',
      'Stop and use port 8080 instead',
      'Please change the chart color to emerald',
      'Wait, skip step 2 and write summary.md directly',
      'Do not delete the temp folder',
    ]) {
      assert.equal(
        classifyRunningInputIntent(s),
        'steer',
        `Expected "${s}" to classify as "steer"`,
      );
    }
  });

  it('renames sessions cleanly in ManagedSessionStore, scrubs secrets, and emits session.updated', () => {
    const store = new ManagedSessionStore();
    const secret = 'sk-ant-rename-secret-778899';
    store.updateProviderConfig({
      provider: 'anthropic',
      apiKey: secret,
    });

    const created = store.createSession({ title: 'New Session' });
    const observedEvents: ManagedSessionEvent[] = [];
    const unsub = store.subscribe((ev) => observedEvents.push(ev), { sessionId: created.id });

    const renamed = store.renameSession(created.id, `   Stage Review   ${secret}  `);
    assert.ok(renamed);
    assert.equal(renamed.title.includes(secret), false);
    assert.equal(renamed.title, 'Stage Review [REDACTED]');
    assert.equal(store.getSession(created.id)?.title, 'Stage Review [REDACTED]');

    assert.equal(observedEvents.length, 1);
    assert.equal(observedEvents[0]?.type, 'session.updated');
    if (observedEvents[0]?.type === 'session.updated') {
      assert.equal(observedEvents[0].session.title, 'Stage Review [REDACTED]');
    }

    assert.equal(store.renameSession('wrun_nonexistent000000000000', 'Valid'), null);
    assert.throws(
      () => store.renameSession(created.id, '   \n\t  '),
      (err: unknown) => (err as { statusCode?: number }).statusCode === 400,
    );

    unsub();
    store.close();
  });

  it('supports concurrent askWhileRunning (<300ms) with live tool stdout & stage frame while a 2s worker tool finishes uninterrupted', async () => {
    let sidecarInspectedPayload: {
      allText: string;
      hasImageUrl: boolean;
      hasTools: boolean;
    } | null = null;
    let workerLlmTurnCalls = 0;
    let sidecarLlmCalls = 0;

    const mockLlmServer = createServer(async (req, res) => {
      if (req.method === 'POST' && req.url === '/v1/chat/completions') {
        const body = await readJsonBody(req);
        const extracted = extractFlatMessageText(body);

        if (extracted.allText.includes('<live_execution_snapshot>')) {
          sidecarLlmCalls += 1;
          sidecarInspectedPayload = extracted;
          sendOpenAiSse(res, {
            contentChunks: [
              'Currently in PHASE_ALPHA_4921 ',
              '(stdout marker SCORE_1480, stage frame verified).',
            ],
          });
          return;
        }

        workerLlmTurnCalls += 1;
        if (workerLlmTurnCalls === 1) {
          sendOpenAiSse(res, {
            reasoning: 'Launching 2-second multi-phase simulation script.',
            content: 'Starting simulation now.',
            toolCalls: [
              {
                id: 'call_slow_exec_1',
                name: 'hi0_execute',
                arguments: { code: 'run_multi_phase_simulation()' },
              },
            ],
          });
          return;
        }

        sendOpenAiSse(res, {
          content: 'Primary simulation completed cleanly with final artifact.',
        });
        return;
      }
      res.writeHead(404).end();
    });

    await new Promise<void>((r) => mockLlmServer.listen(0, '127.0.0.1', r));
    cleanups.push(
      () =>
        new Promise<void>((r) => {
          mockLlmServer.close(() => r());
        }),
    );
    const port = (mockLlmServer.address() as AddressInfo).port;

    const db = openManagedSqliteDb(':memory:');
    const world = new SqliteDurableWorld({ db, dbPath: ':memory:' });
    const durability = createSqliteDurability(world);
    const store = new ManagedSessionStore({ db, dbPath: ':memory:' });

    const providerConfig: ManagedResolvedProviderConfig = {
      providerId: 'openai',
      model: 'gpt-5.4',
      baseUrl: `http://127.0.0.1:${port}/v1`,
      effortMode: 'low',
      apiKey: 'sk-test-local-duplex-key',
    };

    let liveToolSnapshot: ManagedLiveToolActivitySnapshot | null = null;
    let toolStartedResolve!: () => void;
    const toolStartedPromise = new Promise<void>((r) => {
      toolStartedResolve = r;
    });
    let toolInterrupted = false;

    const events: ManagedSessionEvent[] = [];
    const session = store.createSession({ title: '2048 Simulation Run' });
    store.appendMessage({
      sessionId: session.id,
      role: 'user',
      text: 'Previous turn context: target score is 2048.',
      mode: 'prompt',
    });

    const emitToStore = (
      sessionId: string,
      payload: Parameters<ManagedSessionStore['appendEvent']>[0] | Record<string, unknown>,
    ): void => {
      const p = payload as Record<string, unknown> & { type: string };
      if (p.type === 'session.updated' && !('session' in p)) {
        const cur = store.getSession(sessionId);
        if (!cur) return;
        const ev = store.appendEvent({
          type: 'session.updated',
          sessionId,
          session: cur,
        });
        events.push(ev);
        return;
      }
      if (p.type === 'tool.started' && 'toolName' in p) {
        const ev = store.appendEvent({
          type: 'tool.started',
          sessionId,
          turnId: String(p.turnId ?? ''),
          tool: {
            callId: String(p.callId),
            toolName: String(p.toolName),
            status: 'running',
            startedAt: Date.now(),
            ...(typeof p.inputPreview === 'string' ? { inputPreview: p.inputPreview } : {}),
          },
        });
        events.push(ev);
        return;
      }
      if (p.type === 'tool.completed' && 'toolName' in p) {
        const ev = store.appendEvent({
          type: 'tool.completed',
          sessionId,
          turnId: String(p.turnId ?? ''),
          tool: {
            callId: String(p.callId),
            toolName: String(p.toolName),
            status: p.isError ? 'failed' : 'completed',
            startedAt: Date.now() - Number(p.durationMs ?? 0),
            endedAt: Date.now(),
            ...(typeof p.outputPreview === 'string' ? { outputPreview: p.outputPreview } : {}),
          },
        });
        events.push(ev);
        return;
      }
      const ev = store.appendEvent({
        ...(p as object),
        sessionId,
      } as Parameters<ManagedSessionStore['appendEvent']>[0]);
      events.push(ev);
    };

    const liveActivityCalls: Array<{
      sessionId: string;
      activeToolName?: string;
      includeRecentFiles?: boolean;
    }> = [];

    const driver = new ManagedFxDriver({
      durability,
      resolveProviderConfig: () => providerConfig,
      getLiveToolActivity: (sid, activeToolName, opts) => {
        liveActivityCalls.push({
          sessionId: sid,
          activeToolName,
          includeRecentFiles: opts?.includeRecentFiles,
        });
        if (!liveToolSnapshot) return null;
        if (opts?.includeRecentFiles) {
          return Promise.resolve(liveToolSnapshot);
        }
        const { recentFiles: _ignored, ...withoutRecent } = liveToolSnapshot;
        return withoutRecent;
      },
      emitEvent: (sid, payload) => {
        emitToStore(sid, payload as unknown as Record<string, unknown>);
      },
      tools: [
        {
          name: 'hi0_execute',
          description: 'Execute Python code in Hi0 container.',
          idempotent: false,
          writes: true,
          inputSchema: {
            type: 'object',
            properties: { code: { type: 'string' } },
            required: ['code'],
          },
          execute: async (_input, ctx) => {
            ctx.signal.addEventListener(
              'abort',
              () => {
                toolInterrupted = true;
              },
              { once: true },
            );
            liveToolSnapshot = {
              phaseTitle: 'PHASE_ALPHA_4921',
              stdoutBytes: 64,
              outputTail: '[step 2/4] PHASE_ALPHA_4921 · SCORE_1480\n',
              recentFiles: [
                {
                  path: '/workspace/out/progress.txt',
                  preview: 'MARKER=PHASE_ALPHA_4921 SCORE=1480',
                },
              ],
            };
            toolStartedResolve();
            await new Promise((r) => setTimeout(r, 1_800));
            liveToolSnapshot = null;
            return JSON.stringify({ ok: true, finalScore: 2048 });
          },
        },
      ],
    });

    const sidecar = new ManagedDuplexSidecar({
      resolveProviderConfig: () => providerConfig,
      buildSnapshot: async (sid) => ({
        sessionId: sid,
        sessionTitle: store.getSession(sid)?.title,
        isRunning: driver.isSessionRunning(sid),
        recentMessages: store.listMessages(sid).slice(-6),
        activeTurn: await driver.getActiveTurnTelemetry(sid),
      }),
      captureStageFrame: async () => ({
        mimeType: 'image/png',
        data: TINY_STAGE_PNG_BASE64,
      }),
      emitEvent: (sid, payload) => {
        emitToStore(sid, payload as unknown as Record<string, unknown>);
      },
    });

    cleanups.push(async () => {
      await sidecar.close();
      await driver.close();
      world.close();
      store.close();
      db.close();
    });

    // Warm up sidecar WASM agent once before timing the concurrent mid-tool call
    await sidecar.askWhileRunning({
      sessionId: session.id,
      question: 'Warmup ping?',
      includeStageFrame: false,
    });
    events.length = 0;
    sidecarInspectedPayload = null;

    // 1. Start primary 1.8s worker turn
    const primarySubmitted = await driver.submitInput(session.id, 'Run 2048 simulation to completion');
    assert.equal(primarySubmitted.action, 'started');

    // Wait until the 1.8s tool is actively running
    await toolStartedPromise;
    assert.equal(driver.isSessionRunning(session.id), true);

    // 2. Fire concurrent sidecar `askWhileRunning` mid-tool!
    const askStart = Date.now();
    const askResult = await sidecar.askWhileRunning({
      sessionId: session.id,
      question: '做到哪一步了？当前多少分？',
    });
    const askElapsedMs = Date.now() - askStart;

    // Sidecar finished in <300ms while primary 1.8s tool is STILL running!
    assert.ok(
      askElapsedMs < 300,
      `Expected sidecar askWhileRunning < 300ms, took ${askElapsedMs}ms`,
    );
    assert.equal(driver.isSessionRunning(session.id), true, 'Primary worker turn must still be running');
    assert.equal(toolInterrupted, false, 'Primary tool must have 0 interruption');
    assert.match(askResult.answer, /PHASE_ALPHA_4921/);
    assert.match(askResult.answer, /SCORE_1480/);
    assert.equal(askResult.activeTurnId, primarySubmitted.turnId);

    // Verify snapshot sent to sidecar LLM carried live tool stdout, recent workspace file, history, and stage image, with 0 tools!
    assert.ok(sidecarInspectedPayload);
    const inspected = sidecarInspectedPayload as {
      allText: string;
      hasImageUrl: boolean;
      hasTools: boolean;
    };
    assert.equal(inspected.hasTools, false, 'Sidecar call must be 100% tool-free');
    assert.equal(inspected.hasImageUrl, true, 'Sidecar call must include live stage frame image');
    assert.match(inspected.allText, /PHASE_ALPHA_4921/);
    assert.match(inspected.allText, /SCORE_1480/);
    assert.match(inspected.allText, /\/workspace\/out\/progress\.txt/);
    assert.match(inspected.allText, /target score is 2048/);
    assert.ok(
      liveActivityCalls.some((c) => c.includeRecentFiles === true),
      'Sidecar getActiveTurnTelemetry must opt in with includeRecentFiles: true',
    );

    // Verify SSE event ordering: sidecar.started -> sidecar.delta -> sidecar.completed arrived BEFORE tool.completed!
    const sidecarStartedIdx = events.findIndex(
      (e) => e.type === 'sidecar.started' && e.queryId === askResult.queryId,
    );
    const sidecarDeltaIdx = events.findIndex(
      (e) => e.type === 'sidecar.delta' && e.queryId === askResult.queryId,
    );
    const sidecarCompletedIdx = events.findIndex(
      (e) => e.type === 'sidecar.completed' && e.queryId === askResult.queryId,
    );
    assert.ok(sidecarStartedIdx >= 0);
    assert.ok(sidecarDeltaIdx > sidecarStartedIdx);
    assert.ok(sidecarCompletedIdx > sidecarDeltaIdx);
    assert.equal(
      events.some((e) => e.type === 'tool.completed'),
      false,
      'sidecar.completed must fire before the 1.8s primary tool completes',
    );

    // 3. Wait for primary worker turn to finish — must complete cleanly with 0 corruption!
    const primaryOutcome = await primarySubmitted.completion;
    assert.equal(primaryOutcome.stopReason, 'end_turn');
    assert.equal(toolInterrupted, false);
    assert.match(primaryOutcome.text, /Primary simulation completed cleanly/);
    assert.equal(sidecarLlmCalls, 2);

    // 4. Run a second primary turn on the same sessionId to prove SqliteDurableWorld journal is 100% intact!
    const secondTurn = await driver.submitInput(session.id, 'Confirm final summary');
    const secondOutcome = await secondTurn.completion;
    assert.equal(secondOutcome.stopReason, 'end_turn');
  });

  it('emits turn.heartbeat during silent thinking and tool execution gaps and cleans up strictly on finish/cancel', async () => {
    let callNum = 0;
    const mockServer = createServer(async (req, res) => {
      if (req.method === 'POST' && req.url === '/v1/chat/completions') {
        await readJsonBody(req);
        callNum += 1;
        if (callNum === 1) {
          // Pause 180ms before responding to trigger `thinking` heartbeat
          await new Promise((r) => setTimeout(r, 180));
          sendOpenAiSse(res, {
            content: 'Running build script.',
            toolCalls: [
              {
                id: 'call_hb_1',
                name: 'shell',
                arguments: { command: 'pnpm build' },
              },
            ],
          });
          return;
        }
        if (callNum === 2) {
          sendOpenAiSse(res, { content: 'Build finished.' });
          return;
        }
        // Call 3: hang until aborted to test cancellation timer cleanup
        req.on('close', () => {
          if (!res.writableEnded) res.end();
        });
        return;
      }
      res.writeHead(404).end();
    });

    await new Promise<void>((r) => mockServer.listen(0, '127.0.0.1', r));
    cleanups.push(
      () =>
        new Promise<void>((r) => {
          mockServer.close(() => r());
        }),
    );
    const port = (mockServer.address() as AddressInfo).port;

    const heartbeats: Array<Extract<ManagedDriverEvent, { type: 'turn.heartbeat' }>> = [];
    const heartbeatLiveCalls: Array<{ includeRecentFiles?: boolean }> = [];
    const driver = new ManagedFxDriver({
      heartbeatIntervalMs: 65,
      resolveProviderConfig: () => ({
        providerId: 'openai',
        model: 'gpt-5.4',
        baseUrl: `http://127.0.0.1:${port}/v1`,
        effortMode: 'low',
        apiKey: 'sk-hb-test',
      }),
      getLiveToolActivity: (_sid, _toolName, opts) => {
        heartbeatLiveCalls.push({ includeRecentFiles: opts?.includeRecentFiles });
        return {
          phaseTitle: 'Bundling workspace',
          stdoutBytes: 256,
          outputTail: 'dist/index.js 42kb\n',
        };
      },
      onEvent: (ev) => {
        if (ev.type === 'turn.heartbeat') {
          heartbeats.push(ev);
        }
      },
      tools: [
        {
          name: 'shell',
          description: 'Run shell command',
          idempotent: false,
          writes: true,
          inputSchema: {
            type: 'object',
            properties: { command: { type: 'string' } },
            required: ['command'],
          },
          execute: async () => {
            await new Promise((r) => setTimeout(r, 190));
            return 'exit 0';
          },
        },
      ],
    });
    cleanups.push(() => driver.close());

    const sub = await driver.submitInput('sess_hb_1', 'Build project');
    const done = await sub.completion;
    assert.equal(done.stopReason, 'end_turn');

    assert.ok(
      heartbeats.some((h) => h.phase === 'thinking'),
      `Expected at least one 'thinking' heartbeat, saw: ${heartbeats.map((h) => h.phase).join(',')}`,
    );
    const execHb = heartbeats.find((h) => h.phase === 'executing_tool');
    assert.ok(execHb, 'Expected at least one executing_tool heartbeat');
    assert.equal(execHb.activeToolName, 'shell');
    assert.match(execHb.detail ?? '', /Bundling workspace/);
    assert.match(execHb.detail ?? '', /256 B stdout/);
    assert.match(execHb.detail ?? '', /dist\/index\.js 42kb/);
    assert.ok(heartbeatLiveCalls.length > 0, 'Expected heartbeat to query getLiveToolActivity');
    assert.ok(
      heartbeatLiveCalls.every((c) => c.includeRecentFiles === false),
      `Expected every heartbeat tick to pass includeRecentFiles: false, saw: ${JSON.stringify(heartbeatLiveCalls)}`,
    );

    // Confirm zero leaked heartbeats after completion
    const countAfterCompletion = heartbeats.length;
    await new Promise((r) => setTimeout(r, 180));
    assert.equal(
      heartbeats.length,
      countAfterCompletion,
      'Zero heartbeats may fire after turn completion',
    );

    // Confirm zero leaked heartbeats after mid-turn cancellation
    const cancelSub = await driver.submitInput('sess_hb_2', 'Hang until cancelled');
    await new Promise((r) => setTimeout(r, 150));
    await driver.cancelSession('sess_hb_2');
    await cancelSub.completion;

    const countAfterCancel = heartbeats.length;
    await new Promise((r) => setTimeout(r, 180));
    assert.equal(
      heartbeats.length,
      countAfterCancel,
      'Zero heartbeats may fire after turn cancellation',
    );
  });

  it('supports ManagedDuplexAudioTransport contract lifecycle cleanly for future bidirectional PCM attachment', async () => {
    let detached = false;
    const framesSent: ManagedPcmAudioFrame[] = [];
    const audioListeners = new Set<(ev: ManagedDuplexAudioEvent) => void>();

    const mockAudioTransport: ManagedDuplexAudioTransport = {
      id: 'gemini-live-pcm-mock',
      get connected() {
        return !detached;
      },
      async attach(opts, getSnapshot) {
        const snap: ManagedLiveExecutionSnapshot = await getSnapshot();
        assert.equal(snap.sessionId, opts.sessionId);
        assert.match(formatLiveExecutionSnapshot(snap), /<live_execution_snapshot>/);
      },
      sendAudioFrame(frame) {
        framesSent.push(frame);
      },
      interruptOutput() {
        for (const fn of audioListeners) {
          fn({ type: 'audio.barge_in', sessionId: 'sess_audio', timestamp: Date.now() });
        }
      },
      subscribe(listener) {
        audioListeners.add(listener);
        return () => audioListeners.delete(listener);
      },
      async detach() {
        detached = true;
      },
    };

    const sidecar = new ManagedDuplexSidecar({
      resolveProviderConfig: () => ({
        providerId: 'openai',
        model: 'gpt-5.4',
        baseUrl: 'http://127.0.0.1:1/v1',
        effortMode: 'low',
        apiKey: 'sk-unused',
      }),
      buildSnapshot: (sessionId) => ({
        sessionId,
        isRunning: true,
        recentMessages: [],
      }),
      audioTransport: mockAudioTransport,
    });

    assert.equal(sidecar.getAudioTransport()?.id, 'gemini-live-pcm-mock');
    await sidecar.getAudioTransport()!.attach(
      { sessionId: 'sess_audio', inputSampleRateHz: 16000, outputSampleRateHz: 24000 },
      () => ({ sessionId: 'sess_audio', isRunning: true, recentMessages: [] }),
    );
    await sidecar.getAudioTransport()!.sendAudioFrame({
      pcm16: new Uint8Array([0, 1, 2, 3]),
      sampleRateHz: 16000,
      channels: 1,
      timestamp: Date.now(),
    });
    assert.equal(framesSent.length, 1);

    await sidecar.close();
    assert.equal(detached, true);
    assert.equal(sidecar.getAudioTransport(), null);
  });

  it('defers retiring FxAgent.close() until active queries bound to it finish without blocking new config callers', async () => {
    let releaseFirstTurn!: () => void;
    let firstTurnStarted!: () => void;
    const firstTurnStartedPromise = new Promise<void>((r) => {
      firstTurnStarted = r;
    });
    const firstTurnGate = new Promise<void>((r) => {
      releaseFirstTurn = r;
    });

    const createdAgents: Array<{ id: number; closed: boolean; closeCount: number }> = [];
    let currentModel = 'model-v1';

    const sidecar = new ManagedDuplexSidecar({
      resolveProviderConfig: () => ({
        providerId: 'openai',
        model: currentModel,
        baseUrl: `http://127.0.0.1:${currentModel === 'model-v1' ? 1111 : 2222}/v1`,
        effortMode: 'low',
        apiKey: 'sk-test-rotate',
      }),
      buildSnapshot: (sessionId) => ({
        sessionId,
        isRunning: true,
        recentMessages: [],
      }),
      createAgent: () => {
        const agentIdx = createdAgents.length;
        const record = { id: agentIdx, closed: false, closeCount: 0 };
        createdAgents.push(record);
        return {
          newSessionId: async () => `eph_${agentIdx}_${Date.now()}`,
          session: () => ({
            prompt: () => {
              if (agentIdx === 0) {
                const iter = (async function* () {
                  firstTurnStarted();
                  await firstTurnGate;
                  yield { type: 'text_delta', delta: 'from-v1' };
                })();
                return Object.assign(iter, {
                  result: firstTurnGate.then(() => ({ stopReason: 'end_turn' as const })),
                });
              }
              const iter = (async function* () {
                yield { type: 'text_delta', delta: 'from-v2' };
              })();
              return Object.assign(iter, {
                result: Promise.resolve({ stopReason: 'end_turn' as const }),
              });
            },
          }),
          close: async () => {
            record.closed = true;
            record.closeCount += 1;
          },
        } as never;
      },
    });
    cleanups.push(() => sidecar.close());

    // Start query #1 on agent #0 (model-v1)
    const q1Promise = sidecar.askWhileRunning({
      sessionId: 'sess_rot',
      question: 'status?',
      includeStageFrame: false,
    });
    await firstTurnStartedPromise;
    assert.equal(createdAgents.length, 1);
    assert.equal(createdAgents[0]!.closed, false);

    // Rotate provider config while query #1 is still in flight, and run query #2 on agent #1
    currentModel = 'model-v2';
    const q2Result = await sidecar.askWhileRunning({
      sessionId: 'sess_rot',
      question: 'new config status?',
      includeStageFrame: false,
    });
    assert.equal(q2Result.ok, true);
    assert.equal(q2Result.answer, 'from-v2');
    assert.equal(createdAgents.length, 2);
    assert.equal(
      createdAgents[0]!.closed,
      false,
      'Retiring FxAgent must remain open while query #1 is still active',
    );

    // Finish query #1 — retiring agent #0 should now close automatically
    releaseFirstTurn();
    const q1Result = await q1Promise;
    assert.equal(q1Result.ok, true);
    assert.equal(q1Result.answer, 'from-v1');
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(
      createdAgents[0]!.closed,
      true,
      'Retiring FxAgent must close once its last bound query finishes',
    );
    assert.equal(createdAgents[0]!.closeCount, 1);
    assert.equal(createdAgents[1]!.closed, false, 'Active replacement FxAgent must remain open');
  });

  it('rejects cancelled or non-completed stop reasons in askWhileRunning and synthesizeIntelligentUi instead of returning ok: true', async () => {
    const emitted: Array<{ type: string }> = [];
    let nextStopReason: 'cancelled' | 'refused' = 'cancelled';

    const sidecar = new ManagedDuplexSidecar({
      resolveProviderConfig: () => ({
        providerId: 'openai',
        model: 'gpt-5.4',
        baseUrl: 'http://127.0.0.1:1/v1',
        effortMode: 'low',
        apiKey: 'sk-test-cancel',
      }),
      buildSnapshot: (sessionId) => ({
        sessionId,
        isRunning: true,
        recentMessages: [],
      }),
      emitEvent: (_sessionId, payload) => {
        emitted.push(payload);
      },
      createAgent: () =>
        ({
          newSessionId: async () => `eph_cancel_${Date.now()}`,
          session: () => ({
            prompt: () => {
              const reason = nextStopReason;
              const iter = (async function* () {
                yield { type: 'text_delta', delta: 'partial' };
              })();
              return Object.assign(iter, {
                result: Promise.resolve({ stopReason: reason }),
              });
            },
          }),
          close: async () => {},
        }) as never,
    });
    cleanups.push(() => sidecar.close());

    nextStopReason = 'cancelled';
    await assert.rejects(
      () =>
        sidecar.askWhileRunning({
          sessionId: 'sess_cancel',
          question: 'what is happening?',
          includeStageFrame: false,
        }),
      /cancelled/i,
    );
    assert.equal(
      emitted.some((e) => e.type === 'sidecar.completed'),
      false,
      'Cancelled askWhileRunning must never emit sidecar.completed',
    );
    assert.equal(
      emitted.some((e) => e.type === 'sidecar.failed'),
      true,
      'Cancelled askWhileRunning must emit sidecar.failed',
    );

    nextStopReason = 'cancelled';
    await assert.rejects(
      () =>
        sidecar.synthesizeIntelligentUi({
          sessionId: 'sess_cancel',
          goal: 'Create a dashboard',
        }),
      /cancelled/i,
    );

    nextStopReason = 'refused';
    await assert.rejects(
      () =>
        sidecar.synthesizeIntelligentUi({
          sessionId: 'sess_cancel',
          goal: 'Create a dashboard',
        }),
      /stopped with reason: refused/i,
    );
  });

  it('uses the resilient fetch wrapper in ManagedDuplexSidecar to recover from transient HTTP 503', async () => {
    let attempts = 0;
    const server = createServer(async (req, res) => {
      await readJsonBody(req);
      attempts += 1;
      if (attempts === 1) {
        res.writeHead(503, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ error: 'temporary_unavailable' }));
        return;
      }
      sendOpenAiSse(res, { content: 'Sidecar recovered cleanly after 503.' });
    });

    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
    const port = (server.address() as AddressInfo).port;

    const sidecar = new ManagedDuplexSidecar({
      resolveProviderConfig: () => ({
        providerId: 'openai',
        model: 'gpt-5.4',
        baseUrl: `http://127.0.0.1:${port}/v1`,
        effortMode: 'low',
        apiKey: 'sk-sidecar-resilient',
      }),
      buildSnapshot: (sessionId) => ({
        sessionId,
        isRunning: true,
        recentMessages: [],
      }),
      resilientFetch: {
        maxRetries: 2,
        sleep: async () => {},
      },
    });

    try {
      const result = await sidecar.askWhileRunning({
        sessionId: 'sess_sidecar_resilient',
        question: 'What is the worker doing?',
      });
      assert.equal(result.ok, true);
      assert.equal(result.answer, 'Sidecar recovered cleanly after 503.');
      assert.equal(attempts, 2);
    } finally {
      await sidecar.close();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it('emits sidecar.started before captureStageFrame resolves, overlaps ensureSidecarAgent with capture, and broadcasts sidecar.completed before onCompleted', async () => {
    const timeline: string[] = [];
    let captureResolved = false;
    let releaseCapture!: () => void;
    const captureGate = new Promise<void>((r) => {
      releaseCapture = r;
    });
    let releaseOnCompleted!: () => void;
    const onCompletedGate = new Promise<void>((r) => {
      releaseOnCompleted = r;
    });
    let agentCreatedWhileCapturePending = false;
    let capturedPromptPayload: unknown = null;

    const sidecar = new ManagedDuplexSidecar({
      resolveProviderConfig: () => ({
        providerId: 'openai',
        model: 'gpt-5.4',
        baseUrl: 'http://127.0.0.1:1/v1',
        effortMode: 'low',
        apiKey: 'sk-test-parallel',
      }),
      buildSnapshot: (sessionId, opts) => {
        assert.equal(
          opts?.includeStageFrame,
          false,
          'askWhileRunning must request lightweight metadata snapshot without stage frame',
        );
        timeline.push('snapshot:meta');
        return {
          sessionId,
          isRunning: true,
          recentMessages: [],
          activeTurn: {
            turnId: 'turn_parallel_1',
            sessionId,
            messageId: 'mmsg_parallel_1',
            startedAt: Date.now() - 1200,
            promptText: 'Run benchmark',
            phase: 'executing_tool',
            elapsedMs: 1200,
            accumulatedText: '',
            accumulatedThought: '',
            completedTools: [],
          },
        };
      },
      captureStageFrame: async () => {
        timeline.push('capture:start');
        await captureGate;
        captureResolved = true;
        timeline.push('capture:end');
        return {
          mimeType: 'image/png',
          data: TINY_STAGE_PNG_BASE64,
        };
      },
      emitEvent: (_sessionId, payload) => {
        timeline.push(`event:${payload.type}`);
        if (payload.type === 'sidecar.started') {
          assert.equal(
            captureResolved,
            false,
            'sidecar.started must emit before captureStageFrame resolves',
          );
          assert.equal(payload.activeTurnId, 'turn_parallel_1');
        }
        if (payload.type === 'sidecar.completed') {
          assert.equal(
            timeline.includes('onCompleted:start'),
            false,
            'sidecar.completed must emit before onCompleted runs',
          );
        }
      },
      onCompleted: async () => {
        timeline.push('onCompleted:start');
        await onCompletedGate;
        timeline.push('onCompleted:end');
      },
      createAgent: () => {
        timeline.push('agent:create');
        if (timeline.includes('capture:start') && !captureResolved) {
          agentCreatedWhileCapturePending = true;
        }
        return {
          newSessionId: async () => 'eph_parallel_1',
          session: () => ({
            prompt: (payload: unknown) => {
              capturedPromptPayload = payload;
              const iter = (async function* () {
                yield { type: 'text_delta', delta: 'Parallel ok' };
              })();
              return Object.assign(iter, {
                result: Promise.resolve({ stopReason: 'end_turn' as const }),
              });
            },
          }),
          close: async () => {},
        } as never;
      },
    });
    cleanups.push(() => sidecar.close());

    const askPromise = sidecar.askWhileRunning({
      sessionId: 'sess_parallel',
      question: 'What is on screen?',
    });

    // Wait until both captureStageFrame and createAgent have started concurrently
    await new Promise((r) => setTimeout(r, 20));
    assert.ok(
      timeline.includes('event:sidecar.started'),
      'sidecar.started should already be emitted while capture is pending',
    );
    assert.equal(
      agentCreatedWhileCapturePending,
      true,
      'ensureSidecarAgent and captureStageFrame must execute concurrently',
    );

    releaseCapture();
    await new Promise((r) => setTimeout(r, 20));
    assert.ok(
      timeline.includes('event:sidecar.completed'),
      'sidecar.completed should emit before onCompleted finishes',
    );
    assert.ok(
      timeline.includes('onCompleted:start'),
      'onCompleted should start after sidecar.completed',
    );
    assert.equal(
      timeline.includes('onCompleted:end'),
      false,
      'onCompleted should still be awaiting its gate',
    );

    releaseOnCompleted();
    const res = await askPromise;
    assert.equal(res.ok, true);
    assert.equal(res.answer, 'Parallel ok');
    assert.ok(Array.isArray(capturedPromptPayload), 'Vision model prompt should include image block');
    assert.equal(
      (capturedPromptPayload as Array<{ type: string }>).some((b) => b.type === 'image'),
      true,
    );

    const startedIdx = timeline.indexOf('event:sidecar.started');
    const captureStartIdx = timeline.indexOf('capture:start');
    const deltaIdx = timeline.indexOf('event:sidecar.delta');
    const completedIdx = timeline.indexOf('event:sidecar.completed');
    const onCompletedIdx = timeline.indexOf('onCompleted:start');
    assert.ok(startedIdx >= 0 && startedIdx < captureStartIdx);
    assert.ok(deltaIdx > startedIdx && completedIdx > deltaIdx);
    assert.ok(onCompletedIdx > completedIdx);
  });

  it('skips captureStageFrame when inferModelCapabilities returns vision: false or includeStageFrame is false', async () => {
    const nonVisionCaps = inferModelCapabilities('deepseek-v4-pro', 'deepseek');
    assert.equal(nonVisionCaps.vision, false);

    let captureCalls = 0;
    let activeModel = 'deepseek-v4-pro';
    let activeProvider: ManagedResolvedProviderConfig['providerId'] = 'deepseek';
    let lastPromptPayload: unknown = null;

    const sidecar = new ManagedDuplexSidecar({
      resolveProviderConfig: () => ({
        providerId: activeProvider,
        model: activeModel,
        baseUrl: 'http://127.0.0.1:1/v1',
        effortMode: 'low',
        apiKey: 'sk-test-nonvision',
      }),
      buildSnapshot: (sessionId, opts) => {
        assert.equal(opts?.includeStageFrame, false);
        return {
          sessionId,
          isRunning: true,
          recentMessages: [],
        };
      },
      captureStageFrame: async () => {
        captureCalls += 1;
        return {
          mimeType: 'image/png',
          data: TINY_STAGE_PNG_BASE64,
        };
      },
      createAgent: () =>
        ({
          newSessionId: async () => `eph_nv_${Date.now()}`,
          session: () => ({
            prompt: (payload: unknown) => {
              lastPromptPayload = payload;
              const iter = (async function* () {
                yield { type: 'text_delta', delta: 'Text only reply' };
              })();
              return Object.assign(iter, {
                result: Promise.resolve({ stopReason: 'end_turn' as const }),
              });
            },
          }),
          close: async () => {},
        }) as never,
    });
    cleanups.push(() => sidecar.close());

    // 1. Non-vision model with default includeStageFrame (true) -> 0 capture calls
    const res1 = await sidecar.askWhileRunning({
      sessionId: 'sess_nv',
      question: 'Status?',
    });
    assert.equal(res1.ok, true);
    assert.equal(captureCalls, 0, 'Non-vision model must never invoke captureStageFrame');
    assert.equal(typeof lastPromptPayload, 'string', 'Non-vision prompt must be text-only');

    // 2. Vision-capable model with explicit includeStageFrame: false -> 0 capture calls
    activeProvider = 'openai';
    activeModel = 'gpt-5.4';
    const res2 = await sidecar.askWhileRunning({
      sessionId: 'sess_nv',
      question: 'Status without frame?',
      includeStageFrame: false,
    });
    assert.equal(res2.ok, true);
    assert.equal(captureCalls, 0, 'includeStageFrame: false must skip captureStageFrame');
    assert.equal(typeof lastPromptPayload, 'string');
  });

  it('degrades cleanly to text-only snapshot when captureStageFrame times out, rejects, or throws', async () => {
    let mode: 'hang' | 'reject' | 'throw' = 'hang';
    let lastPromptPayload: unknown = null;
    const emittedTypes: string[] = [];

    const sidecar = new ManagedDuplexSidecar({
      stageFrameCaptureTimeoutMs: 40,
      resolveProviderConfig: () => ({
        providerId: 'openai',
        model: 'gpt-5.4',
        baseUrl: 'http://127.0.0.1:1/v1',
        effortMode: 'low',
        apiKey: 'sk-test-timeout',
      }),
      buildSnapshot: (sessionId) => ({
        sessionId,
        isRunning: true,
        recentMessages: [],
      }),
      captureStageFrame: () => {
        if (mode === 'hang') {
          return new Promise(() => {
            // Intentionally never resolves
          });
        }
        if (mode === 'reject') {
          return Promise.reject(new Error('capture IPC failed'));
        }
        throw new Error('synchronous capture crash');
      },
      emitEvent: (_sessionId, payload) => {
        emittedTypes.push(payload.type);
      },
      createAgent: () =>
        ({
          newSessionId: async () => `eph_to_${Date.now()}`,
          session: () => ({
            prompt: (payload: unknown) => {
              lastPromptPayload = payload;
              const iter = (async function* () {
                yield { type: 'text_delta', delta: 'Degraded cleanly' };
              })();
              return Object.assign(iter, {
                result: Promise.resolve({ stopReason: 'end_turn' as const }),
              });
            },
          }),
          close: async () => {},
        }) as never,
    });
    cleanups.push(() => sidecar.close());

    for (const nextMode of ['hang', 'reject', 'throw'] as const) {
      mode = nextMode;
      emittedTypes.length = 0;
      lastPromptPayload = null;
      const t0 = Date.now();
      const res = await sidecar.askWhileRunning({
        sessionId: `sess_${nextMode}`,
        question: 'Are you still running?',
      });
      const elapsed = Date.now() - t0;
      assert.equal(res.ok, true, `Expected ok: true for capture mode=${nextMode}`);
      assert.equal(res.answer, 'Degraded cleanly');
      assert.ok(elapsed < 500, `Expected bounded completion for mode=${nextMode}, took ${elapsed}ms`);
      assert.equal(typeof lastPromptPayload, 'string', `Expected text-only prompt for mode=${nextMode}`);
      assert.deepEqual(emittedTypes, ['sidecar.started', 'sidecar.delta', 'sidecar.completed']);
    }
  });

  it('persists batched messages atomically via ManagedSessionStore.appendMessages', () => {
    const store = new ManagedSessionStore();
    const session = store.createSession({ title: 'Batch Persistence Test' });

    const persisted = store.appendMessages([
      {
        id: 'mmsg_ask_u_q1',
        sessionId: session.id,
        role: 'user',
        text: 'Question 1',
        mode: 'ask',
        sidecar: true,
        queryId: 'q1',
        updateSessionPreview: false,
      },
      {
        id: 'mmsg_ask_a_q1',
        sessionId: session.id,
        role: 'assistant',
        text: 'Answer 1',
        mode: 'ask',
        sidecar: true,
        queryId: 'q1',
        stopReason: 'sidecar',
        updateSessionPreview: false,
      },
    ]);
    assert.equal(persisted.length, 2);
    assert.equal(persisted[0]?.role, 'user');
    assert.equal(persisted[1]?.role, 'assistant');

    const listed = store.listMessages(session.id);
    assert.equal(listed.length, 2);
    assert.equal(listed[0]?.id, 'mmsg_ask_u_q1');
    assert.equal(listed[1]?.id, 'mmsg_ask_a_q1');

    // Verify rollback on failure: duplicate ID in second element rolls back the first too
    assert.throws(() => {
      store.appendMessages([
        {
          id: 'mmsg_ask_u_q2',
          sessionId: session.id,
          role: 'user',
          text: 'Question 2',
          mode: 'ask',
          sidecar: true,
          queryId: 'q2',
        },
        {
          id: 'mmsg_ask_a_q1', // duplicate primary key
          sessionId: session.id,
          role: 'assistant',
          text: 'Duplicate',
          mode: 'ask',
          sidecar: true,
          queryId: 'q2',
        },
      ]);
    });
    assert.equal(store.listMessages(session.id).length, 2);

    store.close();
  });

  it('rotates fresh memory() durability per generation across session, byte, and idle budgets and closes retired agents', async () => {
    let fakeNow = 1_000_000;
    const createdAgents: Array<{
      id: number;
      durability: unknown;
      closed: boolean;
      closeCount: number;
      sessions: number;
    }> = [];

    const largeBase64Screenshot = 'A'.repeat(4_096);
    const largeHtmlOutput = `<!DOCTYPE html><html><body>${'x'.repeat(4_096)}</body></html>`;

    const sidecar = new ManagedDuplexSidecar({
      maxSessionsPerGeneration: 3,
      maxBytesPerGeneration: 4_000,
      idleReclaimMs: 60_000,
      now: () => fakeNow,
      resolveProviderConfig: () => ({
        providerId: 'openai',
        model: 'gpt-5.4',
        baseUrl: 'http://127.0.0.1:1/v1',
        effortMode: 'low',
        apiKey: 'sk-test-generation-rotation',
      }),
      buildSnapshot: (sessionId) => ({
        sessionId,
        isRunning: true,
        recentMessages: [],
      }),
      createAgent: (opts) => {
        const record = {
          id: createdAgents.length,
          durability: opts.durability,
          closed: false,
          closeCount: 0,
          sessions: 0,
        };
        createdAgents.push(record);
        return {
          newSessionId: async () => {
            record.sessions += 1;
            return `eph_gen_${record.id}_${record.sessions}`;
          },
          session: () => ({
            prompt: (payload: unknown) => {
              const isUi = typeof payload === 'string' && payload.includes('Build a chart');
              const reply = isUi ? largeHtmlOutput : 'ok';
              const iter = (async function* () {
                yield { type: 'text_delta', delta: reply };
              })();
              return Object.assign(iter, {
                result: Promise.resolve({ stopReason: 'end_turn' as const }),
              });
            },
          }),
          close: async () => {
            record.closed = true;
            record.closeCount += 1;
          },
        } as never;
      },
    });
    cleanups.push(() => sidecar.close());

    // 1. Session-count rotation: 3 tiny asks exhaust maxSessionsPerGeneration=3 and close generation #0
    for (let i = 0; i < 3; i += 1) {
      const res = await sidecar.askWhileRunning({
        sessionId: 'sess_stress',
        question: `tiny q ${i}?`,
        includeStageFrame: false,
      });
      assert.equal(res.ok, true);
    }
    assert.equal(createdAgents.length, 1);
    assert.equal(createdAgents[0]!.sessions, 3);
    assert.equal(
      createdAgents[0]!.closed,
      true,
      'Generation #0 must close automatically once it reaches session limit and drains to 0 active queries',
    );
    assert.equal(createdAgents[0]!.closeCount, 1);

    // 2. Payload-byte rotation with base64 screenshot: 1 call exceeds maxBytesPerGeneration=4000
    const imgRes = await sidecar.askWhileRunning({
      sessionId: 'sess_stress',
      question: 'what is on screen?',
      includeStageFrame: false,
      images: [{ mimeType: 'image/png', data: largeBase64Screenshot }],
    });
    assert.equal(imgRes.ok, true);
    assert.equal(createdAgents.length, 2);
    assert.equal(
      createdAgents[1]!.closed,
      true,
      'Generation #1 must close automatically after large base64 screenshot exceeds byte budget',
    );
    assert.equal(createdAgents[1]!.closeCount, 1);

    // 3. Payload-byte rotation with synthesizeIntelligentUi output
    const uiRes = await sidecar.synthesizeIntelligentUi({
      sessionId: 'sess_stress',
      goal: 'Build a chart',
    });
    assert.equal(uiRes.ok, true);
    assert.equal(createdAgents.length, 3);
    assert.equal(
      createdAgents[2]!.closed,
      true,
      'Generation #2 must close automatically after large UI synthesis output exceeds byte budget',
    );
    assert.equal(createdAgents[2]!.closeCount, 1);

    // 4. Idle reclamation rotation: 1 small ask stays open, advancing clock past idleReclaimMs rotates & closes it
    await sidecar.askWhileRunning({
      sessionId: 'sess_stress',
      question: 'small idle test?',
      includeStageFrame: false,
    });
    assert.equal(createdAgents.length, 4);
    assert.equal(createdAgents[3]!.closed, false, 'Under-budget generation stays warm while active');

    fakeNow += 65_000;
    await sidecar.askWhileRunning({
      sessionId: 'sess_stress',
      question: 'post-idle question?',
      includeStageFrame: false,
    });
    assert.equal(createdAgents.length, 5);
    assert.equal(
      createdAgents[3]!.closed,
      true,
      'Idle generation #3 must rotate and close once idle reclamation window elapses',
    );
    assert.equal(createdAgents[3]!.closeCount, 1);
    assert.equal(createdAgents[4]!.closed, false);

    // Every generation must have received a distinct memory() durability backend instance
    const uniqueDurabilities = new Set(createdAgents.map((a) => a.durability));
    assert.equal(
      uniqueDurabilities.size,
      createdAgents.length,
      'Each FxAgent generation must receive its own fresh memory() durability instance',
    );
    for (const a of createdAgents) {
      assert.ok(a.durability, 'Each FxAgent generation must be configured with a durability backend');
    }

    await sidecar.close();
    assert.equal(createdAgents[4]!.closed, true);
    assert.equal(createdAgents[4]!.closeCount, 1);
  });

  it('prevents close() from racing with pending buildSnapshot or resolveProviderConfig to leak a new FxAgent', async () => {
    let releaseSnapshot!: () => void;
    let snapshotEntered!: () => void;
    const snapshotEnteredPromise = new Promise<void>((r) => {
      snapshotEntered = r;
    });
    const snapshotGate = new Promise<void>((r) => {
      releaseSnapshot = r;
    });

    let releaseConfig!: () => void;
    let configEntered!: () => void;
    const configEnteredPromise = new Promise<void>((r) => {
      configEntered = r;
    });
    const configGate = new Promise<void>((r) => {
      releaseConfig = r;
    });

    let createAgentCalls = 0;

    // Case 1: close() called while buildSnapshot is pending
    const sidecarA = new ManagedDuplexSidecar({
      resolveProviderConfig: () => ({
        providerId: 'openai',
        model: 'gpt-5.4',
        baseUrl: 'http://127.0.0.1:1/v1',
        effortMode: 'low',
        apiKey: 'sk-test-close-race-a',
      }),
      buildSnapshot: async (sessionId) => {
        snapshotEntered();
        await snapshotGate;
        return { sessionId, isRunning: true, recentMessages: [] };
      },
      createAgent: () => {
        createAgentCalls += 1;
        return {
          newSessionId: async () => 'eph_never',
          session: () => ({ prompt: () => { throw new Error('unexpected'); } }),
          close: async () => {},
        } as never;
      },
    });

    const pendingAskA = sidecarA.askWhileRunning({
      sessionId: 'sess_race_a',
      question: 'status?',
      includeStageFrame: false,
    });
    await snapshotEnteredPromise;

    const closeA = sidecarA.close();
    releaseSnapshot();
    await closeA;
    await assert.rejects(() => pendingAskA, /closed|cancelled/i);
    assert.equal(
      createAgentCalls,
      0,
      'close() during pending buildSnapshot must never instantiate an FxAgent',
    );

    // Subsequent calls after close() must reject immediately without instantiating an agent
    await assert.rejects(
      () =>
        sidecarA.askWhileRunning({
          sessionId: 'sess_race_a',
          question: 'after close?',
          includeStageFrame: false,
        }),
      /closed/i,
    );
    assert.equal(createAgentCalls, 0);

    // Case 2: close() called while resolveProviderConfig is pending (both ask & UI synthesis)
    const sidecarB = new ManagedDuplexSidecar({
      resolveProviderConfig: async () => {
        configEntered();
        await configGate;
        return {
          providerId: 'openai',
          model: 'gpt-5.4',
          baseUrl: 'http://127.0.0.1:1/v1',
          effortMode: 'low',
          apiKey: 'sk-test-close-race-b',
        };
      },
      buildSnapshot: (sessionId) => ({
        sessionId,
        isRunning: true,
        recentMessages: [],
      }),
      createAgent: () => {
        createAgentCalls += 1;
        return {
          newSessionId: async () => 'eph_never',
          session: () => ({ prompt: () => { throw new Error('unexpected'); } }),
          close: async () => {},
        } as never;
      },
    });

    const pendingUiB = sidecarB.synthesizeIntelligentUi({
      sessionId: 'sess_race_b',
      goal: 'Create dashboard',
    });
    await configEnteredPromise;

    const closeB = sidecarB.close();
    releaseConfig();
    await closeB;
    await assert.rejects(() => pendingUiB, /closed|cancelled/i);
    assert.equal(
      createAgentCalls,
      0,
      'close() during pending resolveProviderConfig must never instantiate an FxAgent',
    );
  });

  it('routes HTML smoke-test repair to the frontier Gemini model even during concurrent fast Q&A traffic', async () => {
    const brokenHtml = [
      '<!DOCTYPE html><html><head><title>Board</title></head><body>',
      '<canvas id="board"></canvas>',
      '<script>',
      'const grid = [];',
      'function draw() { const ctx = document.getElementById("board").getContext("2d"); if (grid[0][0]) ctx.fillRect(0,0,1,1); }',
      'function init() { grid.push([0]); draw(); }',
      'draw();',
      'init();',
      '</script></body></html>',
    ].join('\n');

    const fixedHtml = [
      '<!DOCTYPE html><html><head><title>Board</title></head><body>',
      '<canvas id="board"></canvas>',
      '<script>',
      'const grid = [];',
      'function draw() { const ctx = document.getElementById("board").getContext("2d"); if (grid[0][0]) ctx.fillRect(0,0,1,1); }',
      'function init() { grid.push([0]); draw(); }',
      'init();',
      '</script></body></html>',
    ].join('\n');

    const makeGoogleInteractionsSse = (text: string): Response => {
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
            usage: { total_input_tokens: 16, total_output_tokens: 16, total_tokens: 32 },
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
    };

    let releaseQaFetch!: () => void;
    let qaFetchStarted!: () => void;
    let initialUiFetchStarted!: () => void;
    const qaFetchStartedPromise = new Promise<void>((r) => {
      qaFetchStarted = r;
    });
    const initialUiFetchStartedPromise = new Promise<void>((r) => {
      initialUiFetchStarted = r;
    });
    const qaFetchGate = new Promise<void>((r) => {
      releaseQaFetch = r;
    });

    const recordedRequests: Array<{ kind: 'qa' | 'initial_ui' | 'repair_ui'; model: string }> = [];

    const sidecar = new ManagedDuplexSidecar({
      resolveProviderConfig: () => ({
        providerId: 'gemini',
        model: 'gemini-4-neon',
        routingMode: 'official_google',
        baseUrl: 'https://generativelanguage.googleapis.com/v1beta',
        apiKey: 'AIzaSyFakeConcurrentRepairKey_01',
        effortMode: 'auto_fast',
      }),
      buildSnapshot: (sessionId) => ({
        sessionId,
        isRunning: true,
        recentMessages: [],
      }),
      fetchImpl: async (_input: unknown, init?: { body?: unknown }) => {
        const rawBody =
          typeof init?.body === 'string'
            ? init.body
            : init?.body instanceof Uint8Array
              ? Buffer.from(init.body.buffer, init.body.byteOffset, init.body.byteLength).toString(
                  'utf8',
                )
              : init?.body instanceof ArrayBuffer
                ? Buffer.from(init.body).toString('utf8')
                : String(init?.body ?? '{}');
        const body = JSON.parse(rawBody || '{}') as Record<string, unknown>;
        const wireModel = String(body.model ?? '');
        const serialized = JSON.stringify(body);

        if (serialized.includes('<live_execution_snapshot>')) {
          recordedRequests.push({ kind: 'qa', model: wireModel });
          qaFetchStarted();
          await qaFetchGate;
          return makeGoogleInteractionsSse('Worker is compiling.');
        }

        if (serialized.includes('<startup_error>')) {
          recordedRequests.push({ kind: 'repair_ui', model: wireModel });
          releaseQaFetch();
          return makeGoogleInteractionsSse(fixedHtml);
        }

        // Initial HTML synthesis waits until concurrent fast Q&A is in flight so
        // activeGoogleWireModels holds GOOGLE_ROUTED_FAST_MODEL when smoke-test repair runs.
        recordedRequests.push({ kind: 'initial_ui', model: wireModel });
        initialUiFetchStarted();
        await qaFetchStartedPromise;
        return makeGoogleInteractionsSse(brokenHtml);
      },
    });
    cleanups.push(() => sidecar.close());

    const synthPromise = sidecar.synthesizeIntelligentUi({
      sessionId: 'sess_concurrent_repair',
      goal: 'Interactive playable board',
      kind: 'app',
      theme: 'dark',
    });
    await initialUiFetchStartedPromise;

    const qaPromise = sidecar.askWhileRunning({
      sessionId: 'sess_concurrent_repair',
      question: 'What is happening right now?',
      includeStageFrame: false,
    });

    const [synth] = await Promise.all([synthPromise, qaPromise]);
    assert.equal(synth.ok, true);

    const initialReq = recordedRequests.find((r) => r.kind === 'initial_ui');
    const qaReq = recordedRequests.find((r) => r.kind === 'qa');
    const repairReq = recordedRequests.find((r) => r.kind === 'repair_ui');

    assert.ok(initialReq, 'Expected initial UI synthesis request');
    assert.ok(qaReq, 'Expected concurrent Q&A request');
    assert.ok(repairReq, 'Expected HTML smoke-test repair request');

    assert.equal(
      initialReq.model,
      GOOGLE_ROUTED_FRONTIER_MODEL,
      'Initial HTML synthesis must route to the frontier Gemini model',
    );
    assert.equal(
      qaReq.model,
      GOOGLE_ROUTED_FAST_MODEL,
      'Concurrent Q&A must route to the fast Gemini model',
    );
    assert.equal(
      repairReq.model,
      GOOGLE_ROUTED_FRONTIER_MODEL,
      'HTML smoke-test repair must stay routed to the frontier Gemini model during concurrent fast Q&A',
    );
  });

  it('keeps overlapping synthesizeIntelligentUi invocations with the same outputId isolated until close()', async () => {
    const sharedOutputId = 'iui_shared_refine';
    const seenContexts: Array<Record<string, unknown> | undefined> = [];
    const signals: AbortSignal[] = [];

    let firstPromptEntered!: () => void;
    let secondPromptEntered!: () => void;
    let releaseFirstUnwind!: () => void;
    const firstPromptEnteredPromise = new Promise<void>((r) => {
      firstPromptEntered = r;
    });
    const secondPromptEnteredPromise = new Promise<void>((r) => {
      secondPromptEntered = r;
    });
    const firstUnwindGate = new Promise<void>((r) => {
      releaseFirstUnwind = r;
    });

    let promptCount = 0;
    const sidecar = new ManagedDuplexSidecar({
      resolveProviderConfig: () => ({
        providerId: 'gemini',
        model: 'gemini-4-neon',
        routingMode: 'official_google',
        baseUrl: 'https://generativelanguage.googleapis.com/v1beta',
        apiKey: 'AIzaSyFakeOverlapUiKey_01',
        effortMode: 'auto_fast',
      }),
      buildSnapshot: (sessionId) => ({
        sessionId,
        isRunning: true,
        recentMessages: [],
      }),
      createAgent: () =>
        ({
          newSessionId: async () => `eph_ui_${promptCount + 1}`,
          session: (_sid: string, opts?: { context?: Record<string, unknown> }) => {
            seenContexts.push(opts?.context);
            return {
              prompt: (_payload: unknown, promptOpts?: { signal?: AbortSignal }) => {
                const idx = promptCount++;
                const signal = promptOpts?.signal;
                assert.ok(signal, 'Expected prompt signal');
                signals.push(signal);

                if (idx === 0) {
                  const iter = (async function* () {
                    firstPromptEntered();
                    await firstUnwindGate;
                  })();
                  return Object.assign(iter, {
                    result: firstUnwindGate.then(() => ({ stopReason: 'cancelled' as const })),
                  });
                }

                const waitForAbort = new Promise<void>((resolve) => {
                  if (signal.aborted) {
                    resolve();
                  } else {
                    signal.addEventListener('abort', () => resolve(), { once: true });
                  }
                });
                const iter = (async function* () {
                  secondPromptEntered();
                  await waitForAbort;
                })();
                return Object.assign(iter, {
                  result: waitForAbort.then(() => ({ stopReason: 'cancelled' as const })),
                });
              },
            };
          },
          close: async () => {},
        }) as never,
    });
    cleanups.push(() => sidecar.close());

    const activeGoogleWireModels = (
      sidecar as unknown as { activeGoogleWireModels: Map<string, { model: string; startedAt: number }> }
    ).activeGoogleWireModels;

    const firstAbort = new AbortController();
    const firstPromise = sidecar.synthesizeIntelligentUi({
      sessionId: 'sess_overlap_ui',
      outputId: sharedOutputId,
      goal: 'Render initial dashboard',
      signal: firstAbort.signal,
    });
    await firstPromptEnteredPromise;
    assert.equal(sidecar.activeQueryCount, 1);
    assert.equal(activeGoogleWireModels.size, 1);

    // Synchronously abort the first call and start a replacement with the exact same outputId
    firstAbort.abort();
    const secondPromise = sidecar.synthesizeIntelligentUi({
      sessionId: 'sess_overlap_ui',
      outputId: sharedOutputId,
      goal: 'Refine dashboard layout',
    });
    await secondPromptEnteredPromise;
    assert.equal(sidecar.activeQueryCount, 2);
    assert.equal(activeGoogleWireModels.size, 2);

    // Let the first invocation unwind; its finally block must NOT evict the second invocation
    releaseFirstUnwind();
    await assert.rejects(() => firstPromise, /cancelled/i);
    assert.equal(sidecar.activeQueryCount, 1);
    assert.equal(activeGoogleWireModels.size, 1);
    assert.equal(signals[1]?.aborted, false);

    // Preserved external outputId in session context for both invocations
    assert.equal(seenContexts[0]?.uiSynthesisId, sharedOutputId);
    assert.equal(seenContexts[1]?.uiSynthesisId, sharedOutputId);

    // close() must abort the second invocation and clear both tracking maps
    await sidecar.close();
    assert.equal(signals[1]?.aborted, true);
    await assert.rejects(() => secondPromise, /cancelled|closed/i);
    assert.equal(sidecar.activeQueryCount, 0);
    assert.equal(activeGoogleWireModels.size, 0);
  });

  it('keeps overlapping askWhileRunning invocations with the same queryId isolated until close()', async () => {
    const sharedQueryId = 'ask_shared_retry';
    const seenContexts: Array<Record<string, unknown> | undefined> = [];
    const emittedQueryIds: Array<{ type: string; queryId?: string }> = [];
    const signals: AbortSignal[] = [];

    let firstPromptEntered!: () => void;
    let secondPromptEntered!: () => void;
    let releaseFirstUnwind!: () => void;
    const firstPromptEnteredPromise = new Promise<void>((r) => {
      firstPromptEntered = r;
    });
    const secondPromptEnteredPromise = new Promise<void>((r) => {
      secondPromptEntered = r;
    });
    const firstUnwindGate = new Promise<void>((r) => {
      releaseFirstUnwind = r;
    });

    let promptCount = 0;
    const sidecar = new ManagedDuplexSidecar({
      resolveProviderConfig: () => ({
        providerId: 'gemini',
        model: 'gemini-4-neon',
        routingMode: 'official_google',
        baseUrl: 'https://generativelanguage.googleapis.com/v1beta',
        apiKey: 'AIzaSyFakeOverlapAskKey_01',
        effortMode: 'auto_fast',
      }),
      buildSnapshot: (sessionId) => ({
        sessionId,
        isRunning: true,
        recentMessages: [],
      }),
      emitEvent: (_sid, payload) => {
        emittedQueryIds.push({
          type: payload.type,
          ...('queryId' in payload && typeof payload.queryId === 'string'
            ? { queryId: payload.queryId }
            : {}),
        });
      },
      createAgent: () =>
        ({
          newSessionId: async () => `eph_ask_${promptCount + 1}`,
          session: (_sid: string, opts?: { context?: Record<string, unknown> }) => {
            seenContexts.push(opts?.context);
            return {
              prompt: (_payload: unknown, promptOpts?: { signal?: AbortSignal }) => {
                const idx = promptCount++;
                const signal = promptOpts?.signal;
                assert.ok(signal, 'Expected prompt signal');
                signals.push(signal);

                if (idx === 0) {
                  const iter = (async function* () {
                    firstPromptEntered();
                    await firstUnwindGate;
                  })();
                  return Object.assign(iter, {
                    result: firstUnwindGate.then(() => ({ stopReason: 'cancelled' as const })),
                  });
                }

                const waitForAbort = new Promise<void>((resolve) => {
                  if (signal.aborted) {
                    resolve();
                  } else {
                    signal.addEventListener('abort', () => resolve(), { once: true });
                  }
                });
                const iter = (async function* () {
                  secondPromptEntered();
                  await waitForAbort;
                })();
                return Object.assign(iter, {
                  result: waitForAbort.then(() => ({ stopReason: 'cancelled' as const })),
                });
              },
            };
          },
          close: async () => {},
        }) as never,
    });
    cleanups.push(() => sidecar.close());

    const activeGoogleWireModels = (
      sidecar as unknown as { activeGoogleWireModels: Map<string, { model: string; startedAt: number }> }
    ).activeGoogleWireModels;

    const firstAbort = new AbortController();
    const firstPromise = sidecar.askWhileRunning({
      sessionId: 'sess_overlap_ask',
      queryId: sharedQueryId,
      question: 'First status check?',
      includeStageFrame: false,
      signal: firstAbort.signal,
    });
    await firstPromptEnteredPromise;
    assert.equal(sidecar.activeQueryCount, 1);
    assert.equal(activeGoogleWireModels.size, 1);

    firstAbort.abort();
    const secondPromise = sidecar.askWhileRunning({
      sessionId: 'sess_overlap_ask',
      queryId: sharedQueryId,
      question: 'Retry status check?',
      includeStageFrame: false,
    });
    await secondPromptEnteredPromise;
    assert.equal(sidecar.activeQueryCount, 2);
    assert.equal(activeGoogleWireModels.size, 2);

    releaseFirstUnwind();
    await assert.rejects(() => firstPromise, /cancelled/i);
    assert.equal(sidecar.activeQueryCount, 1);
    assert.equal(activeGoogleWireModels.size, 1);
    assert.equal(signals[1]?.aborted, false);

    assert.equal(seenContexts[0]?.sidecarQueryId, sharedQueryId);
    assert.equal(seenContexts[1]?.sidecarQueryId, sharedQueryId);
    assert.ok(
      emittedQueryIds.some((ev) => ev.type === 'sidecar.started' && ev.queryId === sharedQueryId),
    );

    await sidecar.close();
    assert.equal(signals[1]?.aborted, true);
    await assert.rejects(() => secondPromise, /cancelled|closed/i);
    assert.equal(sidecar.activeQueryCount, 0);
    assert.equal(activeGoogleWireModels.size, 0);
  });

  it('aborts synthesizeIntelligentUi immediately after ensureSidecarAgent when closed or aborted', async () => {
    // Case 1: Caller signal aborts while ensureSidecarAgent is executing
    let abortCaseNewSessionCalls = 0;
    let abortCasePromptCalls = 0;
    const callerAbort = new AbortController();
    const sidecarAbort = new ManagedDuplexSidecar({
      resolveProviderConfig: () => ({
        providerId: 'openai',
        model: 'gpt-5.4',
        baseUrl: 'http://127.0.0.1:1/v1',
        effortMode: 'low',
        apiKey: 'sk-test-post-ensure-abort',
      }),
      buildSnapshot: (sessionId) => ({
        sessionId,
        isRunning: true,
        recentMessages: [],
      }),
      createAgent: () => {
        callerAbort.abort();
        return {
          newSessionId: async () => {
            abortCaseNewSessionCalls += 1;
            return 'eph_should_not_run';
          },
          session: () => ({
            prompt: () => {
              abortCasePromptCalls += 1;
              throw new Error('prompt should not be called');
            },
          }),
          close: async () => {},
        } as never;
      },
    });
    cleanups.push(() => sidecarAbort.close());

    await assert.rejects(
      () =>
        sidecarAbort.synthesizeIntelligentUi({
          sessionId: 'sess_post_ensure_abort',
          goal: 'Build interactive app',
          kind: 'app',
          signal: callerAbort.signal,
        }),
      /cancelled/i,
    );
    assert.equal(abortCaseNewSessionCalls, 0);
    assert.equal(abortCasePromptCalls, 0);
    assert.equal(sidecarAbort.activeQueryCount, 0);

    // Case 2: sidecar.close() is invoked while ensureSidecarAgent is executing
    let closeCaseNewSessionCalls = 0;
    let closeCasePromptCalls = 0;
    let pendingClose: Promise<void> | null = null;
    const sidecarClose = new ManagedDuplexSidecar({
      resolveProviderConfig: () => ({
        providerId: 'openai',
        model: 'gpt-5.4',
        baseUrl: 'http://127.0.0.1:1/v1',
        effortMode: 'low',
        apiKey: 'sk-test-post-ensure-close',
      }),
      buildSnapshot: (sessionId) => ({
        sessionId,
        isRunning: true,
        recentMessages: [],
      }),
      createAgent: () => {
        pendingClose = sidecarClose.close();
        return {
          newSessionId: async () => {
            closeCaseNewSessionCalls += 1;
            return 'eph_should_not_run';
          },
          session: () => ({
            prompt: () => {
              closeCasePromptCalls += 1;
              throw new Error('prompt should not be called');
            },
          }),
          close: async () => {},
        } as never;
      },
    });

    await assert.rejects(
      () =>
        sidecarClose.synthesizeIntelligentUi({
          sessionId: 'sess_post_ensure_close',
          goal: 'Build interactive app',
          kind: 'app',
        }),
      /closed/i,
    );
    assert.ok(pendingClose, 'Expected close() to have been triggered during ensureSidecarAgent');
    await pendingClose;
    assert.equal(closeCaseNewSessionCalls, 0);
    assert.equal(closeCasePromptCalls, 0);
    assert.equal(sidecarClose.activeQueryCount, 0);
  });

  it('rotates memory-backed generations during sampleText on session and byte budgets and defers retirement while active queries drain', async () => {
    let fakeNow = 2_000_000;
    const createdAgents: Array<{
      id: number;
      durability: unknown;
      closed: boolean;
      closeCount: number;
      sessions: number;
    }> = [];

    const largePrompt = 'P'.repeat(4_096);
    const largeResponse = 'R'.repeat(4_096);

    let holdFirstPromptEntered!: () => void;
    let releaseHeldPrompt!: () => void;
    const heldPromptEnteredPromise = new Promise<void>((r) => {
      holdFirstPromptEntered = r;
    });
    const heldPromptGate = new Promise<void>((r) => {
      releaseHeldPrompt = r;
    });

    const sidecar = new ManagedDuplexSidecar({
      maxSessionsPerGeneration: 3,
      maxBytesPerGeneration: 4_000,
      idleReclaimMs: 60_000,
      now: () => fakeNow,
      resolveProviderConfig: () => ({
        providerId: 'openai',
        model: 'gpt-5.4',
        baseUrl: 'http://127.0.0.1:1/v1',
        effortMode: 'low',
        apiKey: 'sk-test-sample-generation-rotation',
      }),
      buildSnapshot: (sessionId) => ({
        sessionId,
        isRunning: true,
        recentMessages: [],
      }),
      createAgent: (opts) => {
        const record = {
          id: createdAgents.length,
          durability: opts.durability,
          closed: false,
          closeCount: 0,
          sessions: 0,
        };
        createdAgents.push(record);
        return {
          newSessionId: async () => {
            record.sessions += 1;
            return `eph_sample_gen_${record.id}_${record.sessions}`;
          },
          session: () => ({
            prompt: (payload: unknown) => {
              const promptStr = typeof payload === 'string' ? payload : '';
              if (promptStr === 'hold-open') {
                const iter = (async function* () {
                  holdFirstPromptEntered();
                  await heldPromptGate;
                  yield { type: 'text_delta', delta: 'held-done' };
                })();
                return Object.assign(iter, {
                  result: heldPromptGate.then(() => ({ stopReason: 'end_turn' as const })),
                });
              }
              const reply = promptStr === 'large-reply' ? largeResponse : 'ok';
              const iter = (async function* () {
                yield { type: 'text_delta', delta: reply };
              })();
              return Object.assign(iter, {
                result: Promise.resolve({ stopReason: 'end_turn' as const }),
              });
            },
          }),
          close: async () => {
            record.closed = true;
            record.closeCount += 1;
          },
        } as never;
      },
    });
    cleanups.push(() => sidecar.close());

    // 1. Session-count rotation: 3 small sampleText calls exhaust maxSessionsPerGeneration=3
    for (let i = 0; i < 3; i += 1) {
      const res = await sidecar.sampleText({
        sessionId: 'sess_sample_rot',
        input: `small sample ${i}`,
      });
      assert.equal(res.text, 'ok');
      assert.equal(res.model, 'gpt-5.4');
    }
    assert.equal(createdAgents.length, 1);
    assert.equal(createdAgents[0]!.sessions, 3);
    assert.equal(
      createdAgents[0]!.closed,
      true,
      'Generation #0 must close automatically once sampleText reaches session limit',
    );
    assert.equal(createdAgents[0]!.closeCount, 1);

    // 2. Prompt-byte rotation: 1 large sampleText prompt exceeds maxBytesPerGeneration=4000
    const largePromptRes = await sidecar.sampleText({
      sessionId: 'sess_sample_rot',
      input: largePrompt,
    });
    assert.equal(largePromptRes.text, 'ok');
    assert.equal(createdAgents.length, 2);
    assert.equal(
      createdAgents[1]!.closed,
      true,
      'Generation #1 must close automatically after large sampleText prompt exceeds byte budget',
    );
    assert.equal(createdAgents[1]!.closeCount, 1);

    // 3. Response-byte rotation: 1 large sampleText response exceeds maxBytesPerGeneration=4000
    const largeReplyRes = await sidecar.sampleText({
      sessionId: 'sess_sample_rot',
      input: 'large-reply',
    });
    assert.equal(largeReplyRes.text, largeResponse);
    assert.equal(createdAgents.length, 3);
    assert.equal(
      createdAgents[2]!.closed,
      true,
      'Generation #2 must close automatically after large sampleText response exceeds byte budget',
    );
    assert.equal(createdAgents[2]!.closeCount, 1);

    // 4. Deferred retirement when sampleText hits rotation limit while another query is active
    const heldPromise = sidecar.sampleText({
      sessionId: 'sess_sample_rot',
      input: 'hold-open',
    });
    await heldPromptEnteredPromise;
    assert.equal(createdAgents.length, 4);
    assert.equal(createdAgents[3]!.closed, false);

    // Two more sampleText calls exhaust generation #3's 3-session limit while heldPromise is active
    await sidecar.sampleText({ sessionId: 'sess_sample_rot', input: 'concurrent-1' });
    await sidecar.sampleText({ sessionId: 'sess_sample_rot', input: 'concurrent-2' });
    assert.equal(createdAgents.length, 4);
    assert.equal(
      createdAgents[3]!.closed,
      false,
      'Generation #3 must stay open while an active query is still running on it',
    );

    // Next sampleText call rotates to generation #4 and retires generation #3 without closing it yet
    const rotatedRes = await sidecar.sampleText({
      sessionId: 'sess_sample_rot',
      input: 'after-rotation',
    });
    assert.equal(rotatedRes.text, 'ok');
    assert.equal(createdAgents.length, 5);
    assert.equal(
      createdAgents[3]!.closed,
      false,
      'Retiring generation #3 must defer closing until its active query drains to zero',
    );

    // Releasing the held query drains generation #3 and triggers its deferred close
    releaseHeldPrompt();
    const heldRes = await heldPromise;
    assert.equal(heldRes.text, 'held-done');
    assert.equal(
      createdAgents[3]!.closed,
      true,
      'Retiring generation #3 must close once its final active query finishes',
    );
    assert.equal(createdAgents[3]!.closeCount, 1);

    const uniqueDurabilities = new Set(createdAgents.map((a) => a.durability));
    assert.equal(uniqueDurabilities.size, createdAgents.length);

    await sidecar.close();
    assert.equal(createdAgents[4]!.closed, true);
    assert.equal(createdAgents[4]!.closeCount, 1);
  });

  it('rejects sampleText immediately when closed, pre-aborted, or racing with close or abort', async () => {
    // Case 1: Closed sidecar rejects immediately without calling resolveProviderConfig or createAgent
    let closedResolveCalls = 0;
    let closedCreateCalls = 0;
    const closedSidecar = new ManagedDuplexSidecar({
      resolveProviderConfig: () => {
        closedResolveCalls += 1;
        return {
          providerId: 'openai',
          model: 'gpt-5.4',
          baseUrl: 'http://127.0.0.1:1/v1',
          effortMode: 'low',
          apiKey: 'sk-test-sample-closed',
        };
      },
      buildSnapshot: (sessionId) => ({ sessionId, isRunning: true, recentMessages: [] }),
      createAgent: () => {
        closedCreateCalls += 1;
        throw new Error('createAgent should not be called on closed sidecar');
      },
    });
    await closedSidecar.close();
    await assert.rejects(
      () => closedSidecar.sampleText({ sessionId: 'sess_closed', input: 'hello' }),
      /ManagedDuplexSidecar is closed\./,
    );
    assert.equal(closedResolveCalls, 0);
    assert.equal(closedCreateCalls, 0);
    assert.equal(closedSidecar.activeQueryCount, 0);

    // Case 2: Pre-aborted signal rejects immediately without calling resolveProviderConfig or createAgent
    let preAbortedResolveCalls = 0;
    let preAbortedCreateCalls = 0;
    const preAbortedSidecar = new ManagedDuplexSidecar({
      resolveProviderConfig: () => {
        preAbortedResolveCalls += 1;
        return {
          providerId: 'openai',
          model: 'gpt-5.4',
          baseUrl: 'http://127.0.0.1:1/v1',
          effortMode: 'low',
          apiKey: 'sk-test-sample-pre-aborted',
        };
      },
      buildSnapshot: (sessionId) => ({ sessionId, isRunning: true, recentMessages: [] }),
      createAgent: () => {
        preAbortedCreateCalls += 1;
        throw new Error('createAgent should not be called on pre-aborted sample');
      },
    });
    cleanups.push(() => preAbortedSidecar.close());
    const preAborted = new AbortController();
    preAborted.abort();
    await assert.rejects(
      () =>
        preAbortedSidecar.sampleText({
          sessionId: 'sess_pre_aborted',
          input: 'hello',
          signal: preAborted.signal,
        }),
      /Sample request cancelled\./,
    );
    assert.equal(preAbortedResolveCalls, 0);
    assert.equal(preAbortedCreateCalls, 0);
    assert.equal(preAbortedSidecar.activeQueryCount, 0);

    // Case 3: close() while resolveProviderConfig is pending
    let configEnteredClose!: () => void;
    let releaseConfigClose!: () => void;
    const configEnteredClosePromise = new Promise<void>((r) => {
      configEnteredClose = r;
    });
    const configCloseGate = new Promise<void>((r) => {
      releaseConfigClose = r;
    });
    let raceCloseCreateCalls = 0;
    const raceCloseSidecar = new ManagedDuplexSidecar({
      resolveProviderConfig: async () => {
        configEnteredClose();
        await configCloseGate;
        return {
          providerId: 'openai',
          model: 'gpt-5.4',
          baseUrl: 'http://127.0.0.1:1/v1',
          effortMode: 'low',
          apiKey: 'sk-test-sample-race-close',
        };
      },
      buildSnapshot: (sessionId) => ({ sessionId, isRunning: true, recentMessages: [] }),
      createAgent: () => {
        raceCloseCreateCalls += 1;
        throw new Error('createAgent should not be called after close() during resolveProviderConfig');
      },
    });
    const pendingSampleClose = raceCloseSidecar.sampleText({
      sessionId: 'sess_race_close',
      input: 'hello',
    });
    await configEnteredClosePromise;
    const closePromise = raceCloseSidecar.close();
    releaseConfigClose();
    await closePromise;
    await assert.rejects(() => pendingSampleClose, /ManagedDuplexSidecar is closed\./);
    assert.equal(raceCloseCreateCalls, 0);
    assert.equal(raceCloseSidecar.activeQueryCount, 0);

    // Case 4: signal.abort() while resolveProviderConfig is pending
    let configEnteredAbort!: () => void;
    let releaseConfigAbort!: () => void;
    const configEnteredAbortPromise = new Promise<void>((r) => {
      configEnteredAbort = r;
    });
    const configAbortGate = new Promise<void>((r) => {
      releaseConfigAbort = r;
    });
    let raceAbortCreateCalls = 0;
    const raceAbortSidecar = new ManagedDuplexSidecar({
      resolveProviderConfig: async () => {
        configEnteredAbort();
        await configAbortGate;
        return {
          providerId: 'openai',
          model: 'gpt-5.4',
          baseUrl: 'http://127.0.0.1:1/v1',
          effortMode: 'low',
          apiKey: 'sk-test-sample-race-abort',
        };
      },
      buildSnapshot: (sessionId) => ({ sessionId, isRunning: true, recentMessages: [] }),
      createAgent: () => {
        raceAbortCreateCalls += 1;
        throw new Error('createAgent should not be called after abort during resolveProviderConfig');
      },
    });
    cleanups.push(() => raceAbortSidecar.close());
    const configRaceAbort = new AbortController();
    const pendingSampleAbort = raceAbortSidecar.sampleText({
      sessionId: 'sess_race_abort',
      input: 'hello',
      signal: configRaceAbort.signal,
    });
    await configEnteredAbortPromise;
    configRaceAbort.abort();
    releaseConfigAbort();
    await assert.rejects(() => pendingSampleAbort, /Sample request cancelled\./);
    assert.equal(raceAbortCreateCalls, 0);
    assert.equal(raceAbortSidecar.activeQueryCount, 0);

    // Case 5: Caller signal aborts while ensureSidecarAgent is executing
    let postEnsureAbortNewSessionCalls = 0;
    let postEnsureAbortPromptCalls = 0;
    const postEnsureAbort = new AbortController();
    const postEnsureAbortSidecar = new ManagedDuplexSidecar({
      resolveProviderConfig: () => ({
        providerId: 'openai',
        model: 'gpt-5.4',
        baseUrl: 'http://127.0.0.1:1/v1',
        effortMode: 'low',
        apiKey: 'sk-test-sample-post-ensure-abort',
      }),
      buildSnapshot: (sessionId) => ({ sessionId, isRunning: true, recentMessages: [] }),
      createAgent: () => {
        postEnsureAbort.abort();
        return {
          newSessionId: async () => {
            postEnsureAbortNewSessionCalls += 1;
            return 'eph_should_not_run';
          },
          session: () => ({
            prompt: () => {
              postEnsureAbortPromptCalls += 1;
              throw new Error('prompt should not be called');
            },
          }),
          close: async () => {},
        } as never;
      },
    });
    cleanups.push(() => postEnsureAbortSidecar.close());
    await assert.rejects(
      () =>
        postEnsureAbortSidecar.sampleText({
          sessionId: 'sess_sample_post_ensure_abort',
          input: 'hello',
          signal: postEnsureAbort.signal,
        }),
      /Sample request cancelled\./,
    );
    assert.equal(postEnsureAbortNewSessionCalls, 0);
    assert.equal(postEnsureAbortPromptCalls, 0);
    assert.equal(postEnsureAbortSidecar.activeQueryCount, 0);

    // Case 6: sidecar.close() is invoked while ensureSidecarAgent is executing
    let postEnsureCloseNewSessionCalls = 0;
    let postEnsureClosePromptCalls = 0;
    let postEnsureAgentClosed = false;
    let pendingPostEnsureClose: Promise<void> | null = null;
    const postEnsureCloseSidecar = new ManagedDuplexSidecar({
      resolveProviderConfig: () => ({
        providerId: 'openai',
        model: 'gpt-5.4',
        baseUrl: 'http://127.0.0.1:1/v1',
        effortMode: 'low',
        apiKey: 'sk-test-sample-post-ensure-close',
      }),
      buildSnapshot: (sessionId) => ({ sessionId, isRunning: true, recentMessages: [] }),
      createAgent: () => {
        pendingPostEnsureClose = postEnsureCloseSidecar.close();
        return {
          newSessionId: async () => {
            postEnsureCloseNewSessionCalls += 1;
            return 'eph_should_not_run';
          },
          session: () => ({
            prompt: () => {
              postEnsureClosePromptCalls += 1;
              throw new Error('prompt should not be called');
            },
          }),
          close: async () => {
            postEnsureAgentClosed = true;
          },
        } as never;
      },
    });
    await assert.rejects(
      () =>
        postEnsureCloseSidecar.sampleText({
          sessionId: 'sess_sample_post_ensure_close',
          input: 'hello',
        }),
      /ManagedDuplexSidecar is closed\./,
    );
    assert.ok(pendingPostEnsureClose, 'Expected close() to have been triggered during ensureSidecarAgent');
    await pendingPostEnsureClose;
    assert.equal(postEnsureCloseNewSessionCalls, 0);
    assert.equal(postEnsureClosePromptCalls, 0);
    assert.equal(postEnsureAgentClosed, true);
    assert.equal(postEnsureCloseSidecar.activeQueryCount, 0);
  });
});
