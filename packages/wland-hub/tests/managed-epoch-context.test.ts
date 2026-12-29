import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, it } from 'node:test';
import { ManagedSessionStore } from '@hi0/managed-agent';
import { createDurableManagedAgentBackend } from '../src/managed-agent-durable-backend.js';

const tempDirs: string[] = [];
const closers: Array<() => Promise<void> | void> = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), `hi0-epoch-backend-${prefix}-`));
  tempDirs.push(dir);
  return dir;
}

async function waitForCondition(
  predicate: () => boolean,
  timeoutMs = 5_000,
  label = 'condition',
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 15));
  }
  throw new Error(`Timed out waiting for ${label}`);
}

function makeGoogleInteractionsSseResponse(text = 'Done.'): Response {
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
        usage: { total_input_tokens: 200, total_output_tokens: 16, total_tokens: 216 },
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

function makeOpenAiSseFetch(replyText = 'Done.'): typeof fetch {
  return async () => {
    const sse = [
      `data: {"id":"chatcmpl-1","object":"chat.completion.chunk","choices":[{"index":0,"delta":{"role":"assistant","content":${JSON.stringify(replyText)}},"finish_reason":null}]}`,
      '',
      'data: {"id":"chatcmpl-1","object":"chat.completion.chunk","choices":[{"index":0,"delta":{},"finish_reason":"stop"}]}',
      '',
      'data: [DONE]',
      '',
    ].join('\n');
    return new Response(sse, {
      status: 200,
      headers: { 'content-type': 'text/event-stream' },
    });
  };
}

afterEach(async () => {
  while (closers.length > 0) {
    const fn = closers.pop();
    if (fn) {
      await Promise.resolve(fn()).catch(() => undefined);
    }
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) {
      rmSync(dir, { recursive: true, force: true });
    }
  }
});

describe('Managed durable backend scalar context reads & proactive epoch rotation gate', () => {
  it('skips listMessagesWithSeqAfter and tool_traces_json JSON.parse across resolveFxSessionId, composeSessionInstructions, maybePrepareCleanEpoch, and turn.completed', async () => {
    const dataDir = makeTempDir('steady-turn');
    const dbPath = join(dataDir, 'managed-agent.sqlite');
    const workspaceDir = makeTempDir('steady-ws');

    // Seed a session with 6 prior turns (below the 10-turn pre-compaction & 12-turn rotation thresholds),
    // 3 screenshot steps (below the 4-image pre-compaction threshold), and large ~8.5 KB tool_traces_json payloads.
    const seedStore = new ManagedSessionStore({ dbPath });
    const session = seedStore.createSession({ title: 'Visual Session' });
    const now = Date.now();
    const bigPreview = 'A'.repeat(8_000);
    for (let i = 0; i < 6; i += 1) {
      seedStore.appendMessage({
        sessionId: session.id,
        role: 'user',
        text: `User prompt ${i}`,
        createdAt: now - (20 - i * 2) * 1_000,
      });
      seedStore.appendMessage({
        sessionId: session.id,
        role: 'assistant',
        text: `Assistant reply ${i}`,
        createdAt: now - (19 - i * 2) * 1_000,
        toolTraces: [
          {
            callId: `call_${i}`,
            toolName: i < 3 ? 'hi0_screenshot' : 'hi0_read_file',
            status: 'completed',
            startedAt: now - (19 - i * 2) * 1_000,
            outputPreview: bigPreview,
          },
        ],
      });
    }
    seedStore.close();

    const backend = createDurableManagedAgentBackend(
      {
        tools: [],
        baseDataDir: dataDir,
        getSpaceDir: () => workspaceDir,
        onTurnStarted: () => {},
        onTurnFinished: () => {},
      },
      { dbPath, fetchImpl: makeOpenAiSseFetch('All set.') },
    );
    closers.push(() => backend.close());

    await backend.updateProviderConfig({
      activeProvider: 'openai',
      model: 'gpt-4o-mini',
      apiKey: 'sk-test-epoch-steady-0001',
    });

    let completed = false;
    const unsub = backend.subscribeEvents((ev) => {
      if (ev.sessionId === session.id && ev.type === 'turn.completed') {
        completed = true;
      }
    });
    closers.push(() => unsub());

    // Spy on ManagedSessionStore methods and JSON.parse (excluding getSessionDetail HTTP payload hydration)
    let getFxContextCalls = 0;
    let getFxMetadataCalls = 0;
    let listAfterCalls = 0;
    let traceJsonParseCalls = 0;
    let inGetSessionDetail = 0;

    const origGetCtx = ManagedSessionStore.prototype.getFxSessionContext;
    const origGetMeta = ManagedSessionStore.prototype.getFxSessionMetadata;
    const origListAfter = ManagedSessionStore.prototype.listMessagesWithSeqAfter;
    const origGetDetail = ManagedSessionStore.prototype.getSessionDetail;
    const origJsonParse = JSON.parse;

    ManagedSessionStore.prototype.getFxSessionContext = function (...args) {
      getFxContextCalls += 1;
      return origGetCtx.apply(this, args);
    };
    ManagedSessionStore.prototype.getFxSessionMetadata = function (...args) {
      getFxMetadataCalls += 1;
      return origGetMeta.apply(this, args);
    };
    ManagedSessionStore.prototype.listMessagesWithSeqAfter = function (...args) {
      listAfterCalls += 1;
      return origListAfter.apply(this, args);
    };
    ManagedSessionStore.prototype.getSessionDetail = function (...args) {
      inGetSessionDetail += 1;
      try {
        return origGetDetail.apply(this, args);
      } finally {
        inGetSessionDetail -= 1;
      }
    };
    JSON.parse = ((text: string, reviver?: Parameters<typeof JSON.parse>[1]) => {
      if (
        inGetSessionDetail === 0 &&
        typeof text === 'string' &&
        text.includes(bigPreview.slice(0, 64))
      ) {
        traceJsonParseCalls += 1;
      }
      return origJsonParse(text, reviver);
    }) as typeof JSON.parse;

    try {
      await backend.submitInput(session.id, 'Quick follow-up question');
      await waitForCondition(() => completed, 5_000, 'turn.completed');
    } finally {
      ManagedSessionStore.prototype.getFxSessionContext = origGetCtx;
      ManagedSessionStore.prototype.getFxSessionMetadata = origGetMeta;
      ManagedSessionStore.prototype.listMessagesWithSeqAfter = origListAfter;
      ManagedSessionStore.prototype.getSessionDetail = origGetDetail;
      JSON.parse = origJsonParse;
    }

    assert.ok(
      getFxMetadataCalls >= 2,
      `Expected resolveFxSessionId and composeSessionInstructions to call getFxSessionMetadata (got ${getFxMetadataCalls})`,
    );
    assert.ok(
      getFxContextCalls >= 2,
      `Expected maybePrepareCleanEpoch and turn.completed to call getFxSessionContext (got ${getFxContextCalls})`,
    );
    assert.equal(
      listAfterCalls,
      0,
      'listMessagesWithSeqAfter must be skipped when proactive rotation returns { rotated: false } and pre-compaction watermark is not reached',
    );
    assert.equal(
      traceJsonParseCalls,
      0,
      'Zero JSON.parse calls must execute on tool_traces_json during steady-state turn setup and completion',
    );
  });

  it('triggers proactive epoch rotation via listMessagesWithSeqAfter only when threshold is met and preserves exact rotation behavior', async () => {
    const dataDir = makeTempDir('proactive-rotate');
    const dbPath = join(dataDir, 'managed-agent.sqlite');
    const workspaceDir = makeTempDir('proactive-ws');

    // Seed 12 prior user turns so priorUserTurns >= 12 triggers proactive rotation
    const seedStore = new ManagedSessionStore({ dbPath });
    const session = seedStore.createSession({ title: 'Long Session' });
    const now = Date.now();
    for (let i = 0; i < 12; i += 1) {
      seedStore.appendMessage({
        sessionId: session.id,
        role: 'user',
        text: `Turn ${i + 1}`,
        createdAt: now - (30 - i * 2) * 1_000,
      });
      seedStore.appendMessage({
        sessionId: session.id,
        role: 'assistant',
        text: `Reply ${i + 1}`,
        createdAt: now - (29 - i * 2) * 1_000,
      });
    }
    const initialFxId = seedStore.getFxSessionContext(session.id)!.fxSessionId;
    seedStore.close();

    const backend = createDurableManagedAgentBackend(
      {
        tools: [],
        baseDataDir: dataDir,
        getSpaceDir: () => workspaceDir,
        onTurnStarted: () => {},
        onTurnFinished: () => {},
      },
      { dbPath, fetchImpl: makeOpenAiSseFetch('Rotated cleanly.') },
    );
    closers.push(() => backend.close());

    await backend.updateProviderConfig({
      activeProvider: 'openai',
      model: 'gpt-4o-mini',
      apiKey: 'sk-test-epoch-rotate-0001',
    });

    let completed = false;
    const unsub = backend.subscribeEvents((ev) => {
      if (ev.sessionId === session.id && ev.type === 'turn.completed') {
        completed = true;
      }
    });
    closers.push(() => unsub());

    let listAfterCalls = 0;
    const origListAfter = ManagedSessionStore.prototype.listMessagesWithSeqAfter;
    ManagedSessionStore.prototype.listMessagesWithSeqAfter = function (...args) {
      listAfterCalls += 1;
      return origListAfter.apply(this, args);
    };

    try {
      await backend.submitInput(session.id, 'Turn 13 triggers proactive rotation');
      await waitForCondition(() => completed, 5_000, 'turn.completed after proactive rotation');
    } finally {
      ManagedSessionStore.prototype.listMessagesWithSeqAfter = origListAfter;
    }

    assert.equal(
      listAfterCalls,
      1,
      'listMessagesWithSeqAfter should run once when proactive rotation proceeds',
    );

    const verifyStore = new ManagedSessionStore({ dbPath });
    try {
      const ctx = verifyStore.getFxSessionContext(session.id);
      assert.ok(ctx);
      assert.equal(ctx.compactionCount, 1);
      assert.notEqual(ctx.fxSessionId, initialFxId);
      assert.ok(ctx.compactionSummary && ctx.compactionSummary.length > 0);
      // Only Turn 13 (user + assistant) remains in the new epoch
      assert.equal(ctx.epochTurnCount, 1);
    } finally {
      verifyStore.close();
    }
  });

  it('schedules background pre-compaction on turn.completed for 10+ turn sessions and hot-swaps cached LLM summary on 12-turn rotation without turn-start Gemini calls', async () => {
    const dataDir = makeTempDir('precompact-12turn');
    const dbPath = join(dataDir, 'managed-agent.sqlite');
    const workspaceDir = makeTempDir('precompact-12turn-ws');

    // Seed 11 prior turns so completing turn 12 triggers background pre-compaction (epochTurnCount >= 10)
    // and turn 13 triggers proactive turn_count rotation (priorUserTurns >= 12)
    const seedStore = new ManagedSessionStore({ dbPath });
    const session = seedStore.createSession({ title: '12-Turn Pre-Compaction' });
    const now = Date.now();
    for (let i = 0; i < 11; i += 1) {
      seedStore.appendMessage({
        sessionId: session.id,
        role: 'user',
        text: `Turn ${i + 1}`,
        createdAt: now - (30 - i * 2) * 1_000,
      });
      seedStore.appendMessage({
        sessionId: session.id,
        role: 'assistant',
        text: `Reply ${i + 1}`,
        createdAt: now - (29 - i * 2) * 1_000,
      });
    }
    const initialFxId = seedStore.getFxSessionContext(session.id)!.fxSessionId;
    seedStore.close();

    const precomputedSummary =
      '## Goal & Active Topics\n- Pre-compacted LLM handoff summary prepared after turn 12.';
    let auxSummaryCalls = 0;
    const geminiFetch: typeof fetch = async (input, init) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      const bodyText = typeof init?.body === 'string' ? init.body : '';
      if (bodyText.includes('Compress the conversation history below') || url.includes(':generateContent')) {
        auxSummaryCalls += 1;
        return new Response(
          JSON.stringify({ outputs: [{ type: 'text', text: precomputedSummary }] }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }
      return makeGoogleInteractionsSseResponse('Handled turn.');
    };

    const backend = createDurableManagedAgentBackend(
      {
        tools: [],
        baseDataDir: dataDir,
        getSpaceDir: () => workspaceDir,
        onTurnStarted: () => {},
        onTurnFinished: () => {},
      },
      { dbPath, fetchImpl: geminiFetch },
    );
    closers.push(() => backend.close());

    await backend.updateProviderConfig({
      activeProvider: 'gemini',
      model: 'gemini-2.5-flash',
      apiKey: 'AIzaSyTestPrecompact12Turn000000000',
    });

    let completedCount = 0;
    const unsub = backend.subscribeEvents((ev) => {
      if (ev.sessionId === session.id && ev.type === 'turn.completed') {
        completedCount += 1;
      }
    });
    closers.push(() => unsub());

    // Turn 12 completes -> should schedule background pre-compaction via auxiliary LLM
    await backend.submitInput(session.id, 'Turn 12 message');
    await waitForCondition(() => completedCount === 1, 5_000, 'turn 12 completed');
    await waitForCondition(() => auxSummaryCalls === 1, 5_000, 'background pre-compaction LLM call');
    // Allow microtask chain to finish storing ready summary
    await new Promise((resolve) => setTimeout(resolve, 25));

    // Turn 13 starts -> proactive turn_count rotation should hot-swap cached summary with zero new aux calls
    const auxCallsBeforeTurn13 = auxSummaryCalls;
    await backend.submitInput(session.id, 'Turn 13 triggers proactive rotation');
    await waitForCondition(() => completedCount === 2, 5_000, 'turn 13 completed');

    assert.equal(
      auxSummaryCalls,
      auxCallsBeforeTurn13,
      'Turn 13 proactive rotation must hot-swap the cached summary without calling auxiliary Gemini on turn start',
    );

    const verifyStore = new ManagedSessionStore({ dbPath });
    try {
      const ctx = verifyStore.getFxSessionContext(session.id);
      assert.ok(ctx);
      assert.equal(ctx.compactionCount, 1);
      assert.notEqual(ctx.fxSessionId, initialFxId);
      assert.equal(ctx.compactionSummary, precomputedSummary);
    } finally {
      verifyStore.close();
    }
  });

  it('schedules background pre-compaction for 4-image sessions and retains cached summary past 30 minutes of idle time', async () => {
    const dataDir = makeTempDir('precompact-4img');
    const dbPath = join(dataDir, 'managed-agent.sqlite');
    const workspaceDir = makeTempDir('precompact-4img-ws');

    const baseNow = Date.now();
    const seedStore = new ManagedSessionStore({ dbPath });
    const session = seedStore.createSession({ title: '4-Image Idle Session' });
    for (let i = 0; i < 4; i += 1) {
      seedStore.appendMessage({
        sessionId: session.id,
        role: 'user',
        text: `Visual step ${i + 1}`,
        createdAt: baseNow - (20 - i * 2) * 1_000,
      });
      seedStore.appendMessage({
        sessionId: session.id,
        role: 'assistant',
        text: `Screenshot ${i + 1} captured`,
        createdAt: baseNow - (19 - i * 2) * 1_000,
        toolTraces: [
          {
            callId: `shot_${i + 1}`,
            toolName: 'hi0_screenshot',
            status: 'completed',
            startedAt: baseNow - (19 - i * 2) * 1_000,
          },
        ],
      });
    }
    const initialFxId = seedStore.getFxSessionContext(session.id)!.fxSessionId;
    seedStore.close();

    const precomputedVisualSummary =
      '## Goal & Active Topics\n- Pre-compacted visual session summary retained past 30m idle window.';
    let auxSummaryCalls = 0;
    const geminiFetch: typeof fetch = async (input, init) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      const bodyText = typeof init?.body === 'string' ? init.body : '';
      if (bodyText.includes('Compress the conversation history below') || url.includes(':generateContent')) {
        auxSummaryCalls += 1;
        return new Response(
          JSON.stringify({ outputs: [{ type: 'text', text: precomputedVisualSummary }] }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }
      return makeGoogleInteractionsSseResponse('Visual reply.');
    };

    const backend = createDurableManagedAgentBackend(
      {
        tools: [],
        baseDataDir: dataDir,
        getSpaceDir: () => workspaceDir,
        onTurnStarted: () => {},
        onTurnFinished: () => {},
      },
      { dbPath, fetchImpl: geminiFetch },
    );
    closers.push(() => backend.close());

    await backend.updateProviderConfig({
      activeProvider: 'gemini',
      model: 'gemini-2.5-flash',
      apiKey: 'AIzaSyTestPrecompact4Img0000000000',
    });

    let completedCount = 0;
    const unsub = backend.subscribeEvents((ev) => {
      if (ev.sessionId === session.id && ev.type === 'turn.completed') {
        completedCount += 1;
      }
    });
    closers.push(() => unsub());

    // Turn 5 completes with epochImageStepCount === 4 -> schedules background pre-compaction
    await backend.submitInput(session.id, 'Summarize the 4 screenshots');
    await waitForCondition(() => completedCount === 1, 5_000, 'visual turn completed');
    await waitForCondition(() => auxSummaryCalls === 1, 5_000, 'visual background pre-compaction');
    await new Promise((resolve) => setTimeout(resolve, 25));

    // Advance Date.now() by 35 minutes (past 30-min stale_images idle trigger, within 60-min cache TTL)
    const origDateNow = Date.now;
    const idleAdvanceMs = 35 * 60 * 1_000;
    Date.now = () => origDateNow() + idleAdvanceMs;
    try {
      const auxCallsBeforeIdleTurn = auxSummaryCalls;
      await backend.submitInput(session.id, 'Returning after 35 minutes idle');
      await waitForCondition(() => completedCount === 2, 5_000, 'post-idle turn completed');

      assert.equal(
        auxSummaryCalls,
        auxCallsBeforeIdleTurn,
        'Post-35m-idle stale_images rotation must hot-swap the cached summary without calling auxiliary Gemini',
      );
    } finally {
      Date.now = origDateNow;
    }

    const verifyStore = new ManagedSessionStore({ dbPath });
    try {
      const ctx = verifyStore.getFxSessionContext(session.id);
      assert.ok(ctx);
      assert.equal(ctx.compactionCount, 1);
      assert.notEqual(ctx.fxSessionId, initialFxId);
      assert.equal(ctx.compactionSummary, precomputedVisualSummary);
    } finally {
      verifyStore.close();
    }
  });

  it('never calls runAuxiliaryGoogleCompactionSummary on proactive maybePrepareCleanEpoch cache misses', async () => {
    const dataDir = makeTempDir('proactive-miss-det');
    const dbPath = join(dataDir, 'managed-agent.sqlite');
    const workspaceDir = makeTempDir('proactive-miss-det-ws');

    // Seed 12 prior turns directly so preCompactor has NO cached entry (cold cache miss)
    const seedStore = new ManagedSessionStore({ dbPath });
    const session = seedStore.createSession({ title: 'Cold Proactive Miss' });
    const now = Date.now();
    for (let i = 0; i < 12; i += 1) {
      seedStore.appendMessage({
        sessionId: session.id,
        role: 'user',
        text: `Turn ${i + 1} working on /workspace/out/brief.md`,
        createdAt: now - (30 - i * 2) * 1_000,
      });
      seedStore.appendMessage({
        sessionId: session.id,
        role: 'assistant',
        text: `Reply ${i + 1}`,
        createdAt: now - (29 - i * 2) * 1_000,
      });
    }
    const initialFxId = seedStore.getFxSessionContext(session.id)!.fxSessionId;
    seedStore.close();

    let auxCallsOnProactiveMiss = 0;
    const slowGeminiFetch: typeof fetch = async (input, init) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      const bodyText = typeof init?.body === 'string' ? init.body : '';
      if (bodyText.includes('Compress the conversation history below') || url.includes(':generateContent')) {
        auxCallsOnProactiveMiss += 1;
        // Simulate slow 404 endpoint that would previously stall turn start for up to 8,000ms
        await new Promise((resolve) => setTimeout(resolve, 2_000));
        return new Response(JSON.stringify({ error: { message: 'Not Found' } }), {
          status: 404,
          headers: { 'content-type': 'application/json' },
        });
      }
      return makeGoogleInteractionsSseResponse('Fast start.');
    };

    const backend = createDurableManagedAgentBackend(
      {
        tools: [],
        baseDataDir: dataDir,
        getSpaceDir: () => workspaceDir,
        onTurnStarted: () => {},
        onTurnFinished: () => {},
      },
      { dbPath, fetchImpl: slowGeminiFetch },
    );
    closers.push(() => backend.close());

    await backend.updateProviderConfig({
      activeProvider: 'gemini',
      model: 'gemini-2.5-flash',
      apiKey: 'AIzaSyTestProactiveMissDet00000000',
    });

    let turnStartedAt: number | null = null;
    let completed = false;
    const unsub = backend.subscribeEvents((ev) => {
      if (ev.sessionId === session.id && ev.type === 'turn.started' && turnStartedAt === null) {
        turnStartedAt = Date.now();
      }
      if (ev.sessionId === session.id && ev.type === 'turn.completed') {
        completed = true;
      }
    });
    closers.push(() => unsub());

    const t0 = Date.now();
    await backend.submitInput(session.id, 'Turn 13 cold cache miss');
    await waitForCondition(() => completed, 5_000, 'turn 13 cold miss completed');

    assert.equal(
      auxCallsOnProactiveMiss,
      0,
      'Proactive maybePrepareCleanEpoch cache miss must never call runAuxiliaryGoogleCompactionSummary',
    );
    assert.ok(turnStartedAt !== null, 'Expected turn.started to be emitted');
    const turnStartMs = turnStartedAt! - t0;
    assert.ok(
      turnStartMs < 1_000,
      `Expected fast deterministic turn start without 8s Gemini stall, took ${turnStartMs}ms`,
    );

    const verifyStore = new ManagedSessionStore({ dbPath });
    try {
      const ctx = verifyStore.getFxSessionContext(session.id);
      assert.ok(ctx);
      assert.equal(ctx.compactionCount, 1);
      assert.notEqual(ctx.fxSessionId, initialFxId);
      assert.ok(ctx.compactionSummary?.includes('/workspace/out/brief.md'));
    } finally {
      verifyStore.close();
    }
  });
});
