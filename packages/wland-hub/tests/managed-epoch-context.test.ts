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

    // Seed a session with 10 prior turns (below the 12-turn proactive rotation threshold)
    // and large ~8.5 KB tool_traces_json payloads on assistant rows.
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
            toolName: 'hi0_screenshot',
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
});
