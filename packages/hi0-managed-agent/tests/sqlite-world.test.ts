import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { hostname, tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { createFxAgent, type FxFetch } from 'libfx';
import {
  SqliteDurableWorld,
  WorldHttpError,
  createSqliteDurability,
  encodeLeaseHost,
} from '../src/index.ts';

const encoder = new TextEncoder();
const decoder = new TextDecoder();

// Valid 1x1 transparent PNG (67 bytes)
const TINY_PNG_BASE64 =
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4nGP4z8DwHwAFAAH/iZk9HQAAAABJRU5ErkJggg==';

function makeOpenAiSseResponse(chunks: Array<Record<string, unknown>>): Response {
  const lines = chunks.map((chunk) => `data: ${JSON.stringify(chunk)}\n\n`).join('') + 'data: [DONE]\n\n';
  return new Response(lines, {
    status: 200,
    headers: { 'content-type': 'text/event-stream' },
  });
}

function makeTextSse(text: string, id = 'chatcmpl_1'): Response {
  return makeOpenAiSseResponse([
    {
      id,
      object: 'chat.completion.chunk',
      choices: [{ index: 0, delta: { role: 'assistant', content: text }, finish_reason: null }],
    },
    {
      id,
      object: 'chat.completion.chunk',
      choices: [{ index: 0, delta: {}, finish_reason: 'stop' }],
      usage: { prompt_tokens: 12, completion_tokens: 6, total_tokens: 18 },
    },
  ]);
}

function makeToolCallSse(
  callId: string,
  toolName: string,
  argsObj: Record<string, unknown>,
  id = 'chatcmpl_tool',
): Response {
  return makeOpenAiSseResponse([
    {
      id,
      object: 'chat.completion.chunk',
      choices: [
        {
          index: 0,
          delta: {
            role: 'assistant',
            tool_calls: [
              {
                index: 0,
                id: callId,
                type: 'function',
                function: { name: toolName, arguments: JSON.stringify(argsObj) },
              },
            ],
          },
          finish_reason: null,
        },
      ],
    },
    {
      id,
      object: 'chat.completion.chunk',
      choices: [{ index: 0, delta: {}, finish_reason: 'tool_calls' }],
      usage: { prompt_tokens: 15, completion_tokens: 10, total_tokens: 25 },
    },
  ]);
}

test('SqliteDurableWorld events, in-band writer fence, UTF-8 & binary streams, and queue delivery', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'hi0-sqlite-world-unit-'));
  const dbPath = join(dir, 'world.sqlite');
  const world = new SqliteDurableWorld({ dbPath, bootId: 'boot_unit_1' });

  try {
    const rawToken = world.createRunId();
    assert.match(rawToken, /^[0-9a-f]{32}$/);
    const runId = `wrun_${rawToken}`;
    assert.match(world.newSessionId(), /^wrun_[0-9a-f]{32}$/);

    // Missing run throws 404 so libfx treats uncreated runs cleanly
    assert.throws(
      () => world.events.list({ runId }),
      (err: unknown) => err instanceof WorldHttpError && err.status === 404,
    );

    const created = (await world.events.create(runId, {
      eventType: 'run_created',
      eventData: { deploymentId: 'test', workflowName: 'libfx/session' },
    })) as { event: { eventId: string } };
    assert.equal(created.event.eventId, `evnt_${'1'.padStart(26, '0')}`);

    // Duplicate run_created throws 409
    assert.throws(
      () => world.events.create(runId, { eventType: 'run_created' }),
      (err: unknown) => err instanceof WorldHttpError && err.status === 409,
    );

    const started = (await world.events.create(runId, {
      eventType: 'run_started',
    })) as { event: { eventId: string } };
    assert.equal(started.event.eventId, `evnt_${'2'.padStart(26, '0')}`);

    // In-band writer fence starts at seqInBand = 1 after run_created
    const stepPayload = encoder.encode(JSON.stringify({ k: 'lease', a: null, holder: 'wkr_1', epoch: 1 }));
    const step1 = (await world.events.create(
      runId,
      {
        eventType: 'step_created',
        correlationId: 'step_1',
        eventData: { stepName: 'fx.log', input: stepPayload },
      },
      { eventCount: 0, inBand: true, expectedSeqInBand: 1 },
    )) as { event: { eventId: string; eventData?: { input?: unknown } }; allocated?: number };

    assert.equal(step1.allocated, 1);
    assert.equal(step1.event.eventId, `evnt_${'3'.padStart(26, '0')}`);
    assert.ok(step1.event.eventData?.input instanceof Uint8Array);

    // Stale expectedSeqInBand must reject with 412 InBandSupersededError
    assert.throws(
      () =>
        world.events.create(
          runId,
          {
            eventType: 'step_created',
            correlationId: 'step_rival',
            eventData: { stepName: 'fx.log', input: stepPayload },
          },
          { eventCount: 0, inBand: true, expectedSeqInBand: 1 },
        ),
      (err: unknown) =>
        err instanceof WorldHttpError &&
        err.status === 412 &&
        err.code === 'in-band-superseded' &&
        err.seqInBand === 2,
    );

    const listedDesc = (await world.events.list({
      runId,
      pagination: { sortOrder: 'desc', limit: 2 },
    })) as {
      data: Array<{ eventId: string }>;
      hasMore: boolean;
      cursor: string | null;
      snapshot: { seq: number; seqInBand: number };
    };
    assert.equal(listedDesc.data.length, 2);
    assert.equal(listedDesc.hasMore, true);
    assert.equal(listedDesc.snapshot.seq, 3);
    assert.equal(listedDesc.snapshot.seqInBand, 2);

    // UTF-8 UI stream writeMulti + live ReadableStream + closeStream
    await world.streams.writeMulti!(runId, 'ui_stream', ['{"line":1}\n', '{"line":2}\n']);
    const infoBefore = (await world.streams.getInfo(runId, 'ui_stream')) as {
      tailIndex: number;
      done: boolean;
    };
    assert.equal(infoBefore.tailIndex, 1);
    assert.equal(infoBefore.done, false);

    const stream = world.streams.get(runId, 'ui_stream', 1) as ReadableStream<Uint8Array>;
    const reader = stream.getReader();
    const firstRead = await reader.read();
    assert.equal(firstRead.done, false);
    assert.equal(decoder.decode(firstRead.value), '{"line":2}\n');

    // Live write wakes pending pull immediately
    const nextReadPromise = reader.read();
    await world.streams.write(runId, 'ui_stream', '{"line":3}\n');
    const secondRead = await nextReadPromise;
    assert.equal(secondRead.done, false);
    assert.equal(decoder.decode(secondRead.value), '{"line":3}\n');

    await world.streams.closeStream(runId, 'ui_stream');
    const eofRead = await reader.read();
    assert.equal(eofRead.done, true);

    // Binary image chunk roundtrip
    const pngBytes = Uint8Array.from(Buffer.from(TINY_PNG_BASE64, 'base64'));
    const sha256 = createHash('sha256').update(pngBytes).digest('hex');
    const imgStream = `img_${sha256}`;
    await world.streams.write(runId, imgStream, pngBytes);
    const imgChunks = (await world.streams.getChunks(runId, imgStream, { limit: 8 })) as {
      data: Array<{ index: number; data: Uint8Array }>;
    };
    assert.equal(imgChunks.data.length, 1);
    assert.deepEqual(imgChunks.data[0]!.data, pngBytes);

    // Queue idempotency + delayed timeoutSeconds redelivery
    const receivedAttempts: number[] = [];
    let finishQueue!: () => void;
    const queueDone = new Promise<void>((res) => {
      finishQueue = res;
    });

    const qHandler = world.createQueueHandler('__test_q_', async (_msg, meta) => {
      receivedAttempts.push(meta.attempt);
      if (meta.attempt === 1) {
        return { timeoutSeconds: 0.02 };
      }
      finishQueue();
      return { ok: true };
    });
    world.registerHandler('__test_q_', qHandler);

    const q1 = await world.queue('__test_q_jobs', { hello: 'world' }, { idempotencyKey: 'idem_1' });
    const q2 = await world.queue('__test_q_jobs', { hello: 'world' }, { idempotencyKey: 'idem_1' });
    assert.equal(q1.messageId, q2.messageId);

    await queueDone;
    await world.flush();
    assert.deepEqual(receivedAttempts, [1, 2]);
  } finally {
    await world.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('Real createFxAgent + createSqliteDurability persists multi-turn tool conversation, replays stream, and roundtrips SHA-256 prompt images across DB close/reopen', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'hi0-libfx-sqlite-e2e-'));
  const dbPath = join(dir, 'managed.sqlite');

  const capturedRequests: Array<{
    messages: Array<Record<string, unknown>>;
  }> = [];

  let callNumber = 0;
  const mockFetch: FxFetch = async (url, init) => {
    assert.equal(url, 'https://mock-provider.hi0.invalid/v1/chat/completions');
    const body = JSON.parse(String(init.body ?? '{}')) as {
      messages: Array<Record<string, unknown>>;
    };
    capturedRequests.push(body);
    callNumber += 1;

    if (callNumber === 1) {
      return makeToolCallSse('call_calc_1', 'compute_magic', { x: 21 });
    }
    if (callNumber === 2) {
      return makeTextSse('The magic number is 42.');
    }
    if (callNumber === 3) {
      return makeTextSse('In turn 1 compute_magic returned 42, and I see your PNG image!');
    }
    throw new Error(`Unexpected model request #${callNumber}`);
  };

  const sharedAgentConfig = {
    name: 'hi0-test-operator',
    provider: {
      name: 'mock-openai',
      baseUrl: 'https://mock-provider.hi0.invalid/v1',
      models: {
        'mock-gpt-6.3-astra': {
          contextWindow: 128_000,
          maxOutputTokens: 4096,
          supportsToolUse: true,
          supportsVision: true,
        },
      },
      modelDefaults: {
        contextWindow: 128_000,
        maxOutputTokens: 4096,
        supportsToolUse: true,
        supportsVision: true,
      },
    },
    credentials: () => ({ apiKey: 'test-ephemeral-key' }),
    model: 'mock-gpt-6.3-astra',
    instructions: 'You are a concise test assistant.',
    fetch: mockFetch,
    handOffOnSigterm: false,
    tools: [
      {
        name: 'compute_magic',
        description: 'Doubles an integer',
        idempotent: true,
        inputSchema: {
          type: 'object',
          properties: { x: { type: 'number' } },
          required: ['x'],
        },
        execute: async (input: { x: number }) => ({ doubled: input.x * 2 }),
      },
    ],
  } as const;

  let sessionId = '';

  try {
    // Boot 1: Create session, execute tool call + assistant reply
    const world1 = new SqliteDurableWorld({ dbPath, bootId: 'boot_e2e_1' });
    const agent1 = createFxAgent({
      ...sharedAgentConfig,
      durability: createSqliteDurability(world1),
    });

    sessionId = await agent1.newSessionId();
    assert.match(sessionId, /^wrun_[0-9a-f]{32}$/);

    const session1 = agent1.session(sessionId);
    const turn1 = session1.prompt('Compute magic for 21');

    const turn1Events: string[] = [];
    let turn1Text = '';
    for await (const ev of turn1) {
      turn1Events.push(ev.type);
      if (ev.type === 'text_delta') {
        turn1Text += ev.delta;
      }
    }
    const res1 = await turn1.result;
    assert.equal(res1.stopReason, 'end_turn');
    assert.equal(turn1Text, 'The magic number is 42.');
    assert.ok(turn1Events.includes('tool_start'));
    assert.ok(turn1Events.includes('tool_end'));

    await agent1.close();
    await world1.close();

    // Boot 2: Reopen on the SAME SQLite WAL file with a new bootId
    const world2 = new SqliteDurableWorld({ dbPath, bootId: 'boot_e2e_2' });
    const agent2 = createFxAgent({
      ...sharedAgentConfig,
      durability: createSqliteDurability(world2),
    });

    const session2 = agent2.session(sessionId);

    // Verify NDJSON UI stream replay from cursor 0 survives process restart
    const replayReader = session2.stream(0).getReader();
    let replayedRaw = '';
    while (!replayedRaw.includes('"turn_end"')) {
      const chunk = await replayReader.read();
      if (chunk.done) break;
      replayedRaw += decoder.decode(chunk.value, { stream: true });
    }
    await replayReader.cancel();
    assert.ok(replayedRaw.includes('The magic number is 42.'));

    // Turn 2: Send multimodal prompt with PNG image + text; verify full Turn 1 history + image reach model
    const turn2 = session2.prompt([
      { type: 'text', text: 'What did compute_magic return earlier, and can you see this image?' },
      { type: 'image', mimeType: 'image/png', data: TINY_PNG_BASE64 },
    ]);

    let turn2Text = '';
    for await (const ev of turn2) {
      if (ev.type === 'text_delta') {
        turn2Text += ev.delta;
      }
    }
    const res2 = await turn2.result;
    assert.equal(res2.stopReason, 'end_turn');
    assert.equal(turn2Text, 'In turn 1 compute_magic returned 42, and I see your PNG image!');

    assert.equal(capturedRequests.length, 3);
    const thirdReqSerialized = JSON.stringify(capturedRequests[2]!.messages);
    // Confirms Turn 1 prompt, tool result {"doubled":42}, and Turn 2 base64 PNG image all survived via SQLite!
    assert.ok(thirdReqSerialized.includes('Compute magic for 21'));
    assert.ok(thirdReqSerialized.includes('42'));
    assert.ok(thirdReqSerialized.includes('image/png'));

    await agent2.close();
    await world2.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('Simulated process crash lease takeover (bootId change) immediately frees orphaned lease without waiting for expiry', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'hi0-libfx-crash-lease-'));
  const dbPath = join(dir, 'crash.sqlite');

  const mockFetch: FxFetch = async () => makeTextSse('Recovered immediately after crash!');

  try {
    // Step 1: Simulate a crashed previous boot (`boot_crashed`) that created a run and wrote an active lease
    // expiring 10 minutes in the future, plus an unacknowledged queue delivery in `delivering` state.
    const crashedWorld = new SqliteDurableWorld({ dbPath, bootId: 'boot_crashed' });
    const sessionId = crashedWorld.newSessionId();

    await crashedWorld.events.create(sessionId, {
      eventType: 'run_created',
      eventData: { deploymentId: 'hi0-managed-agent', workflowName: 'libfx/session' },
    });
    await crashedWorld.events.create(sessionId, { eventType: 'run_started' });

    const staleLeaseEntry = {
      k: 'lease',
      a: null,
      holder: 'wkr_crashed_holder_999',
      epoch: 1,
      expiresAt: Date.now() + 600_000,
      pid: process.pid,
      host: encodeLeaseHost(hostname(), 'boot_crashed'),
      bootId: 'boot_crashed',
    };
    await crashedWorld.events.create(
      sessionId,
      {
        eventType: 'step_created',
        correlationId: 'step_crashed_lease',
        eventData: {
          stepName: 'fx.log',
          input: encoder.encode(JSON.stringify(staleLeaseEntry)),
        },
      },
      { eventCount: 0, inBand: true, expectedSeqInBand: 1 },
    );

    // Leave an orphaned `delivering` row from `boot_crashed` in fx_world_queue as well
    crashedWorld.db
      .prepare(
        `INSERT INTO fx_world_queue (
          message_id, queue_name, idempotency_key, payload_json,
          status, attempt, available_at, boot_id, created_at, updated_at
        ) VALUES (?, '__libfx_wkf_workflow_session', NULL, '{"runId":"noop"}', 'delivering', 1, ?, 'boot_crashed', ?, ?)`,
      )
      .run('msg_orphaned_1', Date.now(), Date.now(), Date.now());

    await crashedWorld.close();

    // Step 2: New Hub boot (`boot_recovered`) opens the same SQLite DB
    const recoveredWorld = new SqliteDurableWorld({ dbPath, bootId: 'boot_recovered' });

    // Orphaned `delivering` row from `boot_crashed` is reset to `pending` immediately on startup
    const recoveredRow = recoveredWorld.db
      .prepare('SELECT status, boot_id FROM fx_world_queue WHERE message_id = ?')
      .get('msg_orphaned_1') as { status: string; boot_id: string | null };
    assert.equal(recoveredRow.status, 'pending');
    assert.equal(recoveredRow.boot_id, null);

    const agent = createFxAgent({
      name: 'hi0-crash-recovery-operator',
      provider: {
        name: 'mock-openai',
        baseUrl: 'https://mock-provider.hi0.invalid/v1',
        modelDefaults: {
          contextWindow: 128_000,
          maxOutputTokens: 4096,
          supportsToolUse: true,
        },
      },
      credentials: () => ({ apiKey: 'test-ephemeral-key' }),
      model: 'mock-gpt-6.3-astra',
      fetch: mockFetch,
      handOffOnSigterm: false,
      durability: createSqliteDurability(recoveredWorld),
    });

    const startedAt = Date.now();
    const turn = agent.session(sessionId).prompt('Resume work after crash');
    let reply = '';
    for await (const ev of turn) {
      if (ev.type === 'text_delta') reply += ev.delta;
    }
    const result = await turn.result;
    const elapsedMs = Date.now() - startedAt;

    assert.equal(result.stopReason, 'end_turn');
    assert.equal(reply, 'Recovered immediately after crash!');
    // Must take over at epoch 2 (> crashed epoch 1) immediately (< 3000ms), NOT wait for the 600,000ms lease!
    assert.equal(result.epoch, 2);
    assert.ok(elapsedMs < 5000, `Expected immediate crash lease takeover, took ${elapsedMs}ms`);

    await agent.close();
    await recoveredWorld.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('SqliteDurableWorld batches stream writes and flushes buffered chunks before getStreamInfo, getStreamChunks, and closeStream', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'hi0-sqlite-world-batch-'));
  const dbPath = join(dir, 'batch.sqlite');
  const world = new SqliteDurableWorld({
    dbPath,
    streamFlushWindowMs: 60_000,
    streamFlushMaxBytes: 64 * 1024,
  });

  try {
    const runId = world.newSessionId();

    // Write multiple small chunks well below the flush threshold and window
    await world.streams.write(runId, 'delta_stream', 'chunk-0|');
    await world.streams.write(runId, 'delta_stream', 'chunk-1|');
    await world.streams.writeMulti!(runId, 'delta_stream', ['chunk-2|', 'chunk-3']);

    // Verify they are buffered before any read/close boundary
    const rawCountBefore = (
      world.db
        .prepare('SELECT COUNT(*) AS cnt FROM fx_world_stream_chunks WHERE run_id = ? AND stream_name = ?')
        .get(runId, 'delta_stream') as { cnt: number }
    ).cnt;
    assert.equal(rawCountBefore, 0);

    // getStreamChunks must synchronously flush buffered chunks first
    const chunksRes = (await world.streams.getChunks(runId, 'delta_stream', { limit: 10 })) as {
      data: Array<{ index: number; data: Uint8Array }>;
      done: boolean;
    };
    assert.equal(chunksRes.data.length, 4);
    assert.equal(
      chunksRes.data.map((c) => decoder.decode(c.data)).join(''),
      'chunk-0|chunk-1|chunk-2|chunk-3',
    );
    assert.equal(chunksRes.done, false);

    // Buffer more chunks, then verify getStreamInfo flushes them synchronously
    await world.streams.write(runId, 'delta_stream', '|chunk-4');
    const infoRes = (await world.streams.getInfo(runId, 'delta_stream')) as {
      tailIndex: number;
      done: boolean;
    };
    assert.equal(infoRes.tailIndex, 4);
    assert.equal(infoRes.done, false);

    // Buffer final chunk, then closeStream must flush it before marking stream closed
    await world.streams.write(runId, 'delta_stream', '|chunk-5');
    await world.streams.closeStream(runId, 'delta_stream');

    const finalChunks = (await world.streams.getChunks(runId, 'delta_stream', { limit: 10 })) as {
      data: Array<{ index: number; data: Uint8Array }>;
      done: boolean;
    };
    assert.equal(finalChunks.data.length, 6);
    assert.equal(
      finalChunks.data.map((c) => decoder.decode(c.data)).join(''),
      'chunk-0|chunk-1|chunk-2|chunk-3|chunk-4|chunk-5',
    );
    assert.equal(finalChunks.done, true);

    // Writing to a closed stream rejects with 409
    await assert.rejects(
      () => world.streams.write(runId, 'delta_stream', 'after-close'),
      (err: unknown) => err instanceof WorldHttpError && err.status === 409,
    );
  } finally {
    await world.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

