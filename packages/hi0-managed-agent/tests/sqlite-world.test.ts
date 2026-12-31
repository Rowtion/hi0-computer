import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { hostname, tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { createFxAgent, type FxFetch } from 'libfx/node';
import {
  ManagedFxDriver,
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

    let redeliveryKeepalive: ReturnType<typeof setTimeout> | undefined;
    try {
      await Promise.race([
        queueDone,
        new Promise<never>((_, reject) => {
          redeliveryKeepalive = setTimeout(
            () => reject(new Error('Timed out waiting for SQLite queue redelivery')),
            5000,
          );
        }),
      ]);
    } finally {
      if (redeliveryKeepalive !== undefined) {
        clearTimeout(redeliveryKeepalive);
      }
    }
    await world.flush();
    assert.deepEqual(receivedAttempts, [1, 2]);
  } finally {
    await world.close();
    rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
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
    const rawBody =
      typeof init.body === 'string'
        ? init.body
        : init.body instanceof Uint8Array
          ? Buffer.from(init.body.buffer, init.body.byteOffset, init.body.byteLength).toString(
              'utf8',
            )
          : init.body instanceof ArrayBuffer
            ? Buffer.from(init.body).toString('utf8')
            : String(init.body ?? '{}');
    const body = JSON.parse(rawBody || '{}') as {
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
  let world1: SqliteDurableWorld | null = null;
  let agent1: ReturnType<typeof createFxAgent> | null = null;
  let world2: SqliteDurableWorld | null = null;
  let agent2: ReturnType<typeof createFxAgent> | null = null;

  try {
    // Boot 1: Create session, execute tool call + assistant reply
    world1 = new SqliteDurableWorld({ dbPath, bootId: 'boot_e2e_1' });
    agent1 = createFxAgent({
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
    agent1 = null;
    await world1.close();
    world1 = null;

    // Boot 2: Reopen on the SAME SQLite WAL file with a new bootId
    world2 = new SqliteDurableWorld({ dbPath, bootId: 'boot_e2e_2' });
    agent2 = createFxAgent({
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
    agent2 = null;
    await world2.close();
    world2 = null;
  } finally {
    await agent2?.close().catch(() => undefined);
    await world2?.close().catch(() => undefined);
    await agent1?.close().catch(() => undefined);
    await world1?.close().catch(() => undefined);
    rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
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
    rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
});

function makeSqliteError(message: string, errcode?: number, code = 'ERR_SQLITE_ERROR'): Error {
  const err = new Error(message) as Error & { code?: string; errcode?: number; errstr?: string };
  err.code = code;
  if (errcode !== undefined) {
    err.errcode = errcode;
  }
  err.errstr = message;
  return err;
}

function withProcessErrorGuard(fn: () => Promise<void>): Promise<void> {
  const uncaught: unknown[] = [];
  const unhandled: unknown[] = [];
  const onUncaught = (err: unknown) => {
    uncaught.push(err);
  };
  const onUnhandled = (reason: unknown) => {
    unhandled.push(reason);
  };
  process.on('uncaughtException', onUncaught);
  process.on('unhandledRejection', onUnhandled);
  return fn().finally(() => {
    process.off('uncaughtException', onUncaught);
    process.off('unhandledRejection', onUnhandled);
    assert.deepEqual(uncaught, [], 'Expected no uncaughtException events');
    assert.deepEqual(unhandled, [], 'Expected no unhandledRejection events');
  });
}

test('drainReadyQueue recovers from transient SQLITE_BUSY and SQLITE_IOERR and swallows non-transient errors', async () => {
  await withProcessErrorGuard(async () => {
    const world = new SqliteDurableWorld({ bootId: 'boot_drain_errors' });
    const warnings: unknown[][] = [];
    const errors: unknown[][] = [];
    const origWarn = console.warn;
    const origError = console.error;
    console.warn = (...args: unknown[]) => {
      warnings.push(args);
    };
    console.error = (...args: unknown[]) => {
      errors.push(args);
    };

    try {
      const origExec = world.db.exec.bind(world.db);
      const origPrepare = world.db.prepare.bind(world.db);

      let busyClaimFailuresLeft = 1;
      let ioerrPeekFailuresLeft = 1;
      let nonTransientClaimFailuresLeft = 0;

      world.db.exec = ((sql: string) => {
        if (sql.startsWith('SAVEPOINT') && busyClaimFailuresLeft > 0) {
          busyClaimFailuresLeft -= 1;
          throw makeSqliteError('database is locked', 5);
        }
        if (sql.startsWith('SAVEPOINT') && nonTransientClaimFailuresLeft > 0) {
          nonTransientClaimFailuresLeft -= 1;
          throw makeSqliteError('database disk image is malformed', 11);
        }
        return origExec(sql);
      }) as typeof world.db.exec;

      world.db.prepare = ((sql: string) => {
        if (sql.includes('SELECT MIN(available_at)') && ioerrPeekFailuresLeft > 0) {
          ioerrPeekFailuresLeft -= 1;
          throw makeSqliteError('disk I/O error', 10);
        }
        return origPrepare(sql);
      }) as typeof world.db.prepare;

      const delivered: string[] = [];
      let resolveAll!: () => void;
      const allDone = new Promise<void>((res) => {
        resolveAll = res;
      });

      const handler = world.createQueueHandler('__err_q_', async (msg) => {
        delivered.push((msg as { id: string }).id);
        if (delivered.length === 2) {
          resolveAll();
        }
        return { ok: true };
      });
      world.registerHandler('__err_q_', handler);

      // Enqueue one immediate and one delayed message
      // Temporarily bypass SAVEPOINT fault for the synchronous queue() enqueue calls
      const savedBusy = busyClaimFailuresLeft;
      busyClaimFailuresLeft = 0;
      await world.queue('__err_q_jobs', { id: 'immediate' });
      await world.queue('__err_q_jobs', { id: 'delayed' }, { delaySeconds: 0.03 });
      busyClaimFailuresLeft = savedBusy;

      // Wait for backoff retries to deliver both messages
      let drainTimeout: ReturnType<typeof setTimeout> | undefined;
      try {
        await Promise.race([
          allDone,
          new Promise<never>((_, reject) => {
            drainTimeout = setTimeout(
              () =>
                reject(
                  new Error(
                    `Timed out waiting for queue recovery; delivered=${JSON.stringify(delivered)}`,
                  ),
                ),
              3000,
            );
          }),
        ]);
      } finally {
        if (drainTimeout) clearTimeout(drainTimeout);
      }
      await world.flush();

      assert.deepEqual(delivered.sort(), ['delayed', 'immediate']);
      assert.equal(busyClaimFailuresLeft, 0);
      assert.equal(ioerrPeekFailuresLeft, 0);
      assert.ok(warnings.length >= 2, `Expected transient warnings to be logged, got ${warnings.length}`);

      // Trigger a non-transient error during drainReadyQueue and ensure it does not throw uncaught
      await world.queue('__err_q_jobs', { id: 'after_perm' });
      nonTransientClaimFailuresLeft = 1;
      await new Promise((r) => setTimeout(r, 80));
      assert.equal(nonTransientClaimFailuresLeft, 0);
      assert.ok(errors.length >= 1, 'Expected non-transient drain error to be logged');
    } finally {
      console.warn = origWarn;
      console.error = origError;
      await world.close();
    }
  });
});

test('deliverQueueItem and requeueOrFail retry transient SQLITE_BUSY/SQLITE_IOERR writes and handle permanent write errors', async () => {
  await withProcessErrorGuard(async () => {
    const world = new SqliteDurableWorld({ bootId: 'boot_write_errors', maxQueueAttempts: 2 });
    const warnings: unknown[][] = [];
    const errors: unknown[][] = [];
    const origWarn = console.warn;
    const origError = console.error;
    console.warn = (...args: unknown[]) => {
      warnings.push(args);
    };
    console.error = (...args: unknown[]) => {
      errors.push(args);
    };

    try {
      const origPrepare = world.db.prepare.bind(world.db);

      let completeBusyLeft = 1;
      let timeoutIoerrLeft = 1;
      let retryBackoffBusyLeft = 1;
      let failIoerrLeft = 1;
      let failPermanentComplete = false;

      world.db.prepare = ((sql: string) => {
        if (sql.includes("SET status = 'completed'")) {
          if (completeBusyLeft > 0) {
            completeBusyLeft -= 1;
            throw makeSqliteError('SQLITE_BUSY: database is locked', 5);
          }
          if (failPermanentComplete) {
            failPermanentComplete = false;
            throw makeSqliteError('SQLITE_CORRUPT: database disk image is malformed', 11);
          }
        }
        if (sql.includes("SET status = 'pending', available_at = ?")) {
          if (timeoutIoerrLeft > 0) {
            timeoutIoerrLeft -= 1;
            throw makeSqliteError('SQLITE_IOERR: disk I/O error', 10);
          }
          if (retryBackoffBusyLeft > 0) {
            retryBackoffBusyLeft -= 1;
            throw makeSqliteError('SQLITE_BUSY: database is locked', 5);
          }
        }
        if (sql.includes("SET status = 'failed'")) {
          if (failIoerrLeft > 0) {
            failIoerrLeft -= 1;
            throw makeSqliteError('SQLITE_IOERR: disk I/O error', 10);
          }
        }
        return origPrepare(sql);
      }) as typeof world.db.prepare;

      let timeoutDoneResolve!: () => void;
      const timeoutDone = new Promise<void>((res) => {
        timeoutDoneResolve = res;
      });
      let failDoneResolve!: () => void;
      const failDone = new Promise<void>((res) => {
        failDoneResolve = res;
      });
      let permDoneResolve!: () => void;
      const permDone = new Promise<void>((res) => {
        permDoneResolve = res;
      });

      const handler = world.createQueueHandler('__write_q_', async (msg, meta) => {
        const kind = (msg as { kind: string }).kind;
        if (kind === 'timeout_then_ok') {
          if (meta.attempt === 1) {
            return { timeoutSeconds: 0.02 };
          }
          timeoutDoneResolve();
          return { ok: true };
        }
        if (kind === 'always_fail') {
          if (meta.attempt >= 2) {
            setTimeout(() => failDoneResolve(), 120);
          }
          throw new Error('simulated handler error');
        }
        if (kind === 'permanent_write_error') {
          failPermanentComplete = true;
          setTimeout(() => permDoneResolve(), 40);
          return { ok: true };
        }
        return { ok: true };
      });
      world.registerHandler('__write_q_', handler);

      const m1 = await world.queue('__write_q_jobs', { kind: 'timeout_then_ok' });
      const m2 = await world.queue('__write_q_jobs', { kind: 'always_fail' });

      let writeTimeout: ReturnType<typeof setTimeout> | undefined;
      try {
        await Promise.race([
          Promise.all([timeoutDone, failDone]),
          new Promise<never>((_, reject) => {
            writeTimeout = setTimeout(
              () => reject(new Error('Timed out waiting for transient write retries')),
              4000,
            );
          }),
        ]);
      } finally {
        if (writeTimeout) clearTimeout(writeTimeout);
      }
      await world.flush();

      const row1 = origPrepare('SELECT status, attempt FROM fx_world_queue WHERE message_id = ?').get(
        m1.messageId,
      ) as { status: string; attempt: number };
      const row2 = origPrepare('SELECT status, attempt FROM fx_world_queue WHERE message_id = ?').get(
        m2.messageId,
      ) as { status: string; attempt: number };

      assert.equal(row1.status, 'completed');
      assert.equal(row1.attempt, 2);
      assert.equal(row2.status, 'failed');
      assert.equal(row2.attempt, 2);
      assert.equal(completeBusyLeft, 0);
      assert.equal(timeoutIoerrLeft, 0);
      assert.equal(retryBackoffBusyLeft, 0);
      assert.equal(failIoerrLeft, 0);
      assert.ok(warnings.length >= 4, `Expected >= 4 transient write warnings, got ${warnings.length}`);

      // Permanent SQLite write error during deliverQueueItem should log without rejecting
      const m3 = await world.queue('__write_q_jobs', { kind: 'permanent_write_error' });
      await permDone;
      await world.flush();

      const row3 = origPrepare('SELECT status FROM fx_world_queue WHERE message_id = ?').get(
        m3.messageId,
      ) as { status: string };
      // Row remains in delivering for next-boot orphan recovery
      assert.equal(row3.status, 'delivering');
      assert.ok(errors.length >= 1, 'Expected permanent write failure to be logged');
    } finally {
      console.warn = origWarn;
      console.error = origError;
      await world.close();
    }
  });
});

test('deliverQueueItem checks closed after response.json() and close() aborts in-flight retry backoff promptly', async () => {
  await withProcessErrorGuard(async () => {
    const world = new SqliteDurableWorld({ bootId: 'boot_close_race' });
    const origWarn = console.warn;
    console.warn = () => {};

    try {
      let jsonStartedResolve!: () => void;
      const jsonStarted = new Promise<void>((res) => {
        jsonStartedResolve = res;
      });
      let releaseJson!: () => void;
      const jsonGate = new Promise<void>((res) => {
        releaseJson = res;
      });

      // Custom raw handler whose Response.json() pauses until after world.close() starts
      world.registerHandler('__close_q_', async () => {
        const fakeResponse = {
          ok: true,
          json: async () => {
            jsonStartedResolve();
            await jsonGate;
            return { ok: true };
          },
        } as unknown as Response;
        return fakeResponse;
      });

      await world.queue('__close_q_jobs', { step: 'mid_json_close' });
      await jsonStarted;

      // Initiate close() while response.json() is still pending, then release json()
      const closePromise = world.close();
      releaseJson();
      await closePromise;
    } finally {
      console.warn = origWarn;
    }

    // Second scenario: close() while deliverQueueItem is sleeping in transient write retry backoff
    const world2 = new SqliteDurableWorld({ bootId: 'boot_close_backoff' });
    const origWarn2 = console.warn;
    console.warn = () => {};
    try {
      const origPrepare = world2.db.prepare.bind(world2.db);
      let hitBusyResolve!: () => void;
      const hitBusy = new Promise<void>((res) => {
        hitBusyResolve = res;
      });

      world2.db.prepare = ((sql: string) => {
        if (sql.includes("SET status = 'completed'")) {
          hitBusyResolve();
          throw makeSqliteError('SQLITE_BUSY: database is locked', 5);
        }
        return origPrepare(sql);
      }) as typeof world2.db.prepare;

      world2.registerHandler(
        '__backoff_close_',
        world2.createQueueHandler('__backoff_close_', async () => ({ ok: true })),
      );
      await world2.queue('__backoff_close_jobs', { step: 'retry_backoff' });
      await hitBusy;

      const closeStarted = Date.now();
      await world2.close();
      const closeElapsedMs = Date.now() - closeStarted;
      assert.ok(closeElapsedMs < 500, `Expected close() to abort retry backoff immediately, took ${closeElapsedMs}ms`);
    } finally {
      console.warn = origWarn2;
      await world2.close();
    }
  });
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
      async () => {
        await world.streams.write(runId, 'delta_stream', 'after-close');
      },
      (err: unknown) => err instanceof WorldHttpError && err.status === 409,
    );
  } finally {
    await world.close();
    rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
});

test('SqliteDurableWorld delivers 100 live token chunks immediately from memory while batching SQLite writes with zero per-call db.prepare', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'hi0-sqlite-world-live-batch-'));
  const dbPath = join(dir, 'live-batch.sqlite');
  const world = new SqliteDurableWorld({
    dbPath,
    streamFlushWindowMs: 30,
    streamFlushMaxBytes: 2048,
  });

  try {
    const runId = world.newSessionId();
    const origExec = world.db.exec.bind(world.db);
    const origPrepare = world.db.prepare.bind(world.db);

    let savepointCount = 0;
    let prepareCount = 0;

    world.db.exec = ((sql: string) => {
      if (sql.startsWith('SAVEPOINT')) {
        savepointCount += 1;
      }
      return origExec(sql);
    }) as typeof world.db.exec;

    world.db.prepare = ((sql: string) => {
      prepareCount += 1;
      return origPrepare(sql);
    }) as typeof world.db.prepare;

    const stream = world.streams.get(runId, 'live_tokens', 0) as ReadableStream<Uint8Array>;
    const reader = stream.getReader();

    const received: string[] = [];
    const readerTask = (async () => {
      while (true) {
        const next = await reader.read();
        if (next.done) break;
        received.push(decoder.decode(next.value));
      }
    })();

    const expected: string[] = [];
    for (let i = 0; i < 100; i += 1) {
      const token = `tok-${String(i).padStart(3, '0')}|`;
      expected.push(token);
      await world.streams.write(runId, 'live_tokens', token);
    }

    // All 100 tokens are 800 bytes total (< 2048 bytes), so live streaming should not have
    // executed 100 SQLite write transactions.
    const savepointsBeforeClose = savepointCount;
    assert.ok(
      savepointsBeforeClose < 10,
      `Expected batched SQLite writes (< 10 savepoints) for 100 small tokens, got ${savepointsBeforeClose}`,
    );

    await world.streams.closeStream(runId, 'live_tokens');
    await readerTask;

    assert.deepEqual(received, expected);
    assert.equal(prepareCount, 0, `Expected zero db.prepare calls on hot stream path, got ${prepareCount}`);
    assert.ok(
      savepointCount <= 5,
      `Expected far fewer than 100 SQLite write transactions across entire turn, got ${savepointCount}`,
    );

    // Durable state in SQLite must contain all 100 chunks after closeStream
    const info = (await world.streams.getInfo(runId, 'live_tokens')) as {
      tailIndex: number;
      done: boolean;
    };
    assert.equal(info.tailIndex, 99);
    assert.equal(info.done, true);

    const chunks = (await world.streams.getChunks(runId, 'live_tokens', { limit: 200 })) as {
      data: Array<{ index: number; data: Uint8Array }>;
      done: boolean;
    };
    assert.equal(chunks.data.length, 100);
    assert.equal(chunks.done, true);
    assert.deepEqual(
      chunks.data.map((c) => decoder.decode(c.data)),
      expected,
    );
    assert.equal(prepareCount, 0, 'Expected getStreamInfo and getStreamChunks to use pre-compiled statements');
  } finally {
    await world.close();
    rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
});

test('SqliteDurableWorld reconciles getStream cursors (startIndex=0 and negative tail offsets) across durable SQLite and pending memory without gaps or duplicates', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'hi0-sqlite-world-reconcile-'));
  const dbPath = join(dir, 'reconcile.sqlite');
  const world = new SqliteDurableWorld({
    dbPath,
    streamFlushWindowMs: 60_000,
    streamFlushMaxBytes: 64 * 1024,
  });

  try {
    const runId = world.newSessionId();

    // Persist chunks 0..3 durably to SQLite
    await world.streams.writeMulti!(runId, 'ui_stream', ['c0', 'c1', 'c2', 'c3']);
    const infoAfterDurable = (await world.streams.getInfo(runId, 'ui_stream')) as {
      tailIndex: number;
      done: boolean;
    };
    assert.equal(infoAfterDurable.tailIndex, 3);

    // Buffer chunks 4..6 in memory (unflushed)
    await world.streams.writeMulti!(runId, 'ui_stream', ['c4', 'c5', 'c6']);
    const persistedCount = (
      world.db
        .prepare('SELECT COUNT(*) AS cnt FROM fx_world_stream_chunks WHERE run_id = ? AND stream_name = ?')
        .get(runId, 'ui_stream') as { cnt: number }
    ).cnt;
    assert.equal(persistedCount, 4);

    // Reader at startIndex = -2 should read only pending in-memory chunks c5, c6 without flushing
    const pendingTailReader = (
      world.streams.get(runId, 'ui_stream', -2) as ReadableStream<Uint8Array>
    ).getReader();
    const pendingTailChunks: string[] = [];
    while (pendingTailChunks.length < 2) {
      const next = await pendingTailReader.read();
      assert.equal(next.done, false);
      pendingTailChunks.push(decoder.decode(next.value));
    }
    assert.deepEqual(pendingTailChunks, ['c5', 'c6']);
    await pendingTailReader.cancel();

    // Still unflushed in SQLite
    const persistedAfterPendingRead = (
      world.db
        .prepare('SELECT COUNT(*) AS cnt FROM fx_world_stream_chunks WHERE run_id = ? AND stream_name = ?')
        .get(runId, 'ui_stream') as { cnt: number }
    ).cnt;
    assert.equal(persistedAfterPendingRead, 4);

    // Reader at startIndex = 0 and reader at negative offset -5 (spanning durable c2..c3 + pending c4..c6)
    const fullReader = (world.streams.get(runId, 'ui_stream', 0) as ReadableStream<Uint8Array>).getReader();
    const tailReader = (world.streams.get(runId, 'ui_stream', -5) as ReadableStream<Uint8Array>).getReader();

    const collectAll = async (r: ReadableStreamDefaultReader<Uint8Array>): Promise<string[]> => {
      const out: string[] = [];
      while (true) {
        const next = await r.read();
        if (next.done) break;
        out.push(decoder.decode(next.value));
      }
      return out;
    };

    const fullPromise = collectAll(fullReader);
    const tailPromise = collectAll(tailReader);

    // Give readers a tick to consume durable + pending chunks, then flush mid-stream and append more
    await new Promise((r) => setTimeout(r, 15));
    await world.streams.getInfo(runId, 'ui_stream'); // flushes c4..c6 to SQLite mid-stream
    await world.streams.write(runId, 'ui_stream', 'c7');
    await world.streams.write(runId, 'ui_stream', 'c8');
    await world.streams.closeStream(runId, 'ui_stream');

    const [fullChunks, tailChunks] = await Promise.all([fullPromise, tailPromise]);
    assert.deepEqual(fullChunks, ['c0', 'c1', 'c2', 'c3', 'c4', 'c5', 'c6', 'c7', 'c8']);
    assert.deepEqual(tailChunks, ['c2', 'c3', 'c4', 'c5', 'c6', 'c7', 'c8']);
  } finally {
    await world.close();
    rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
});

test('SqliteDurableWorld flushes pending stream chunks synchronously on run completion and uses pre-compiled listEvents without SAVEPOINT', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'hi0-sqlite-world-events-'));
  const dbPath = join(dir, 'events.sqlite');
  const world = new SqliteDurableWorld({
    dbPath,
    streamFlushWindowMs: 60_000,
    streamFlushMaxBytes: 64 * 1024,
  });

  try {
    const run1 = world.newSessionId();
    const run2 = world.newSessionId();
    await world.events.create(run1, { eventType: 'run_created' });
    await world.events.create(run1, { eventType: 'run_started' });
    await world.events.create(run1, {
      eventType: 'step_created',
      correlationId: 'step_a',
      eventData: { stepName: 'fx.log', extra: 'one' },
    });
    await world.events.create(run1, {
      eventType: 'step_created',
      correlationId: 'step_b',
      eventData: { stepName: 'fx.log', extra: 'two' },
    });
    await world.events.create(run2, { eventType: 'run_created' });

    // Buffer stream chunks on both runs
    await world.streams.writeMulti!(run1, 'ui_stream', ['r1-a', 'r1-b']);
    await world.streams.write(run2, 'ui_stream', 'r2-a');

    const countRows = (runId: string) =>
      (
        world.db
          .prepare('SELECT COUNT(*) AS cnt FROM fx_world_stream_chunks WHERE run_id = ?')
          .get(runId) as { cnt: number }
      ).cnt;

    assert.equal(countRows(run1), 0);
    assert.equal(countRows(run2), 0);

    // Completing run1 must synchronously flush run1's pending chunks without flushing run2
    await world.events.create(run1, { eventType: 'run_completed' });
    assert.equal(countRows(run1), 2);
    assert.equal(countRows(run2), 0);

    // Spy on db.prepare and db.exec for all 4 listEvents query shapes + 404 + empty cursor
    const origPrepare = world.db.prepare.bind(world.db);
    const origExec = world.db.exec.bind(world.db);
    let prepareCount = 0;
    let savepointCount = 0;

    world.db.prepare = ((sql: string) => {
      prepareCount += 1;
      return origPrepare(sql);
    }) as typeof world.db.prepare;

    world.db.exec = ((sql: string) => {
      if (sql.startsWith('SAVEPOINT')) {
        savepointCount += 1;
      }
      return origExec(sql);
    }) as typeof world.db.exec;

    // 1. ASC without cursor
    const ascPage1 = (await world.events.list({
      runId: run1,
      pagination: { sortOrder: 'asc', limit: 2 },
    })) as {
      data: Array<{ eventId: string; eventType: string }>;
      cursor: string | null;
      hasMore: boolean;
      snapshot: { seq: number; seqInBand: number };
    };
    assert.equal(ascPage1.data.length, 2);
    assert.equal(ascPage1.data[0]!.eventType, 'run_created');
    assert.equal(ascPage1.data[1]!.eventType, 'run_started');
    assert.equal(ascPage1.hasMore, true);
    assert.equal(ascPage1.cursor, '2');
    assert.equal(ascPage1.snapshot.seq, 5);
    assert.equal(ascPage1.snapshot.seqInBand, 1);

    // 2. ASC with cursor
    const ascPage2 = (await world.events.list({
      runId: run1,
      pagination: { sortOrder: 'asc', limit: 10, cursor: ascPage1.cursor! },
    })) as {
      data: Array<{ eventId: string; eventType: string }>;
      cursor: string | null;
      hasMore: boolean;
      snapshot: { seq: number; seqInBand: number };
    };
    assert.equal(ascPage2.data.length, 3);
    assert.equal(ascPage2.hasMore, false);
    assert.equal(ascPage2.cursor, null);
    assert.equal(ascPage2.snapshot.seq, 5);

    // ASC with cursor past end returns empty data with accurate snapshot
    const ascEmpty = (await world.events.list({
      runId: run1,
      pagination: { sortOrder: 'asc', limit: 10, cursor: '5' },
    })) as {
      data: Array<unknown>;
      cursor: string | null;
      hasMore: boolean;
      snapshot: { seq: number; seqInBand: number };
    };
    assert.deepEqual(ascEmpty.data, []);
    assert.equal(ascEmpty.hasMore, false);
    assert.equal(ascEmpty.cursor, null);
    assert.equal(ascEmpty.snapshot.seq, 5);
    assert.equal(ascEmpty.snapshot.seqInBand, 1);

    // 3. DESC without cursor
    const descPage1 = (await world.events.list({
      runId: run1,
      pagination: { sortOrder: 'desc', limit: 2 },
    })) as {
      data: Array<{ eventId: string; eventType: string }>;
      cursor: string | null;
      hasMore: boolean;
      snapshot: { seq: number; seqInBand: number };
    };
    assert.equal(descPage1.data.length, 2);
    assert.equal(descPage1.data[0]!.eventType, 'run_completed');
    assert.equal(descPage1.hasMore, true);
    assert.equal(descPage1.cursor, '4');

    // 4. DESC with cursor
    const descPage2 = (await world.events.list({
      runId: run1,
      pagination: { sortOrder: 'desc', limit: 10, cursor: descPage1.cursor! },
    })) as {
      data: Array<{ eventId: string; eventType: string }>;
      cursor: string | null;
      hasMore: boolean;
      snapshot: { seq: number; seqInBand: number };
    };
    assert.equal(descPage2.data.length, 3);
    assert.equal(descPage2.data[2]!.eventType, 'run_created');
    assert.equal(descPage2.hasMore, false);
    assert.equal(descPage2.cursor, null);

    // DESC with cursor before slot 1 returns empty data with accurate snapshot
    const descEmpty = (await world.events.list({
      runId: run1,
      pagination: { sortOrder: 'desc', limit: 10, cursor: '1' },
    })) as {
      data: Array<unknown>;
      cursor: string | null;
      hasMore: boolean;
      snapshot: { seq: number; seqInBand: number };
    };
    assert.deepEqual(descEmpty.data, []);
    assert.equal(descEmpty.snapshot.seq, 5);

    // Missing run throws 404 without prepare or savepoint
    assert.throws(
      () => world.events.list({ runId: 'wrun_00000000000000000000000000000000' }),
      (err: unknown) => err instanceof WorldHttpError && err.status === 404,
    );

    assert.equal(prepareCount, 0, `Expected zero db.prepare calls during listEvents, got ${prepareCount}`);
    assert.equal(savepointCount, 0, `Expected zero SAVEPOINT calls during listEvents, got ${savepointCount}`);
  } finally {
    await world.close();
    rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
});

test('SqliteDurableWorld preserves cross-connection stream tailing via streamPollMs', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'hi0-sqlite-world-cross-conn-'));
  const dbPath = join(dir, 'cross-conn.sqlite');
  const writerWorld = new SqliteDurableWorld({
    dbPath,
    bootId: 'boot_writer',
    streamFlushWindowMs: 10,
  });
  const readerWorld = new SqliteDurableWorld({
    dbPath,
    bootId: 'boot_reader',
    streamPollMs: 15,
  });

  try {
    const runId = writerWorld.newSessionId();
    const reader = (
      readerWorld.streams.get(runId, 'cross_stream', 0) as ReadableStream<Uint8Array>
    ).getReader();

    const received: string[] = [];
    const readAll = (async () => {
      while (true) {
        const next = await reader.read();
        if (next.done) break;
        received.push(decoder.decode(next.value));
      }
    })();

    await writerWorld.streams.write(runId, 'cross_stream', 'hello-');
    await new Promise((r) => setTimeout(r, 30));
    await writerWorld.streams.write(runId, 'cross_stream', 'world');
    await writerWorld.streams.closeStream(runId, 'cross_stream');

    // Keep the event loop ref'd while waiting for readerWorld's unref'd streamPollMs timer
    let readTimeout: ReturnType<typeof setTimeout> | null = null;
    try {
      await Promise.race([
        readAll,
        new Promise<never>((_, reject) => {
          readTimeout = setTimeout(() => {
            reject(new Error('Timed out waiting for cross-connection stream tailing'));
          }, 5_000);
        }),
      ]);
    } finally {
      if (readTimeout !== null) {
        clearTimeout(readTimeout);
      }
    }
    assert.deepEqual(received, ['hello-', 'world']);
  } finally {
    await readerWorld.close();
    await writerWorld.close();
    rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
});

test('SqliteDurableWorld retains pendingStreamBatches across transient flush errors and keeps live getStream cursors continuous', async () => {
  await withProcessErrorGuard(async () => {
    const world = new SqliteDurableWorld({
      bootId: 'boot_stream_retry',
      streamFlushWindowMs: 15,
      streamFlushMaxBytes: 4096,
    });
    const warnings: unknown[][] = [];
    const errors: unknown[][] = [];
    const origWarn = console.warn;
    const origError = console.error;
    console.warn = (...args: unknown[]) => warnings.push(args);
    console.error = (...args: unknown[]) => errors.push(args);

    try {
      const runId = world.newSessionId();
      const origExec = world.db.exec.bind(world.db);
      let busyFlushLeft = 1;
      let ioerrFlushLeft = 1;
      let permFlushLeft = 0;
      let resolveBusyFlushFired!: () => void;
      const busyFlushFired = new Promise<void>((res) => {
        resolveBusyFlushFired = res;
      });

      world.db.exec = ((sql: string) => {
        if (sql.startsWith('SAVEPOINT')) {
          if (busyFlushLeft > 0) {
            busyFlushLeft -= 1;
            if (busyFlushLeft === 0) {
              resolveBusyFlushFired();
            }
            throw makeSqliteError('SQLITE_BUSY: database is locked', 5);
          }
          if (ioerrFlushLeft > 0) {
            ioerrFlushLeft -= 1;
            throw makeSqliteError('SQLITE_IOERR: disk I/O error', 10);
          }
          if (permFlushLeft > 0) {
            permFlushLeft -= 1;
            throw makeSqliteError('SQLITE_FULL: database or disk is full', 13);
          }
        }
        return origExec(sql);
      }) as typeof world.db.exec;

      const reader = (
        world.streams.get(runId, 'tokens', 0) as ReadableStream<Uint8Array>
      ).getReader();
      const liveChunks: string[] = [];
      const readAll = (async () => {
        while (true) {
          const next = await reader.read();
          if (next.done) break;
          liveChunks.push(decoder.decode(next.value));
        }
      })();

      await world.streams.write(runId, 'tokens', 'chunk-0');
      await world.streams.write(runId, 'tokens', 'chunk-1');

      // Wait deterministically for first timer flush to fail with SQLITE_BUSY
      let busyFlushTimeout: ReturnType<typeof setTimeout> | null = null;
      try {
        await Promise.race([
          busyFlushFired,
          new Promise<never>((_, reject) => {
            busyFlushTimeout = setTimeout(
              () => reject(new Error('Timed out waiting for SQLITE_BUSY stream flush')),
              2000,
            );
          }),
        ]);
      } finally {
        if (busyFlushTimeout !== null) clearTimeout(busyFlushTimeout);
      }
      assert.equal(busyFlushLeft, 0);

      const internal = world as unknown as {
        pendingStreamBatches: Map<string, { startIndex: number; chunks: unknown[]; retryCount: number }>;
      };
      const retainedBatch = internal.pendingStreamBatches.get(`${runId}\0tokens`);
      assert.ok(retainedBatch, 'Batch must remain in pendingStreamBatches after transient flush failure');
      assert.equal(retainedBatch.startIndex, 0);
      assert.equal(retainedBatch.chunks.length, 2);

      // Write more chunks while retry backoff is active — must append to same batch with continuous indices
      await world.streams.write(runId, 'tokens', 'chunk-2');
      await world.streams.write(runId, 'tokens', 'chunk-3');
      assert.equal(retainedBatch.startIndex, 0);
      assert.equal(retainedBatch.chunks.length, 4);

      // Wait for backoff retries (50ms + 100ms) to clear SQLITE_IOERR and commit
      const deadline = Date.now() + 2000;
      while (internal.pendingStreamBatches.has(`${runId}\0tokens`) && Date.now() < deadline) {
        await new Promise((r) => setTimeout(r, 20));
      }
      assert.equal(ioerrFlushLeft, 0);
      assert.equal(internal.pendingStreamBatches.has(`${runId}\0tokens`), false);
      assert.ok(warnings.length >= 2, `Expected >= 2 transient flush warnings, got ${warnings.length}`);

      // Write one more chunk post-recovery and close stream
      await world.streams.write(runId, 'tokens', 'chunk-4');
      await world.streams.closeStream(runId, 'tokens');

      let readTimeout: ReturnType<typeof setTimeout> | null = null;
      try {
        await Promise.race([
          readAll,
          new Promise<never>((_, reject) => {
            readTimeout = setTimeout(() => reject(new Error('Timed out reading live stream')), 3000);
          }),
        ]);
      } finally {
        if (readTimeout !== null) clearTimeout(readTimeout);
      }

      const expected = ['chunk-0', 'chunk-1', 'chunk-2', 'chunk-3', 'chunk-4'];
      assert.deepEqual(liveChunks, expected);

      const durablePage = (await world.streams.getChunks(runId, 'tokens', { limit: 100 })) as {
        data: Array<{ index: number; data: Uint8Array }>;
        done: boolean;
      };
      assert.deepEqual(
        durablePage.data.map((entry: { index: number; data: Uint8Array }) => ({
          index: entry.index,
          text: decoder.decode(entry.data),
        })),
        expected.map((text, index) => ({ index, text })),
      );
      assert.equal(durablePage.done, true);

      // Permanent error on deferred timer flush logs error and evicts batch without uncaught throw
      permFlushLeft = 1;
      await world.streams.write(runId, 'perm_fail', 'doomed');
      const permDeadline = Date.now() + 2000;
      while (
        (permFlushLeft > 0 || internal.pendingStreamBatches.has(`${runId}\0perm_fail`)) &&
        Date.now() < permDeadline
      ) {
        await new Promise((r) => setTimeout(r, 15));
      }
      assert.equal(permFlushLeft, 0);
      assert.equal(internal.pendingStreamBatches.has(`${runId}\0perm_fail`), false);
      assert.ok(errors.length >= 1, 'Expected permanent stream flush error to be logged');
    } finally {
      console.warn = origWarn;
      console.error = origError;
      await world.close();
    }
  });
});

test('SqliteDurableWorld recovers in-process wedged delivering queue rows after runQueueWriteWithRetry exhaustion without disturbing active deliveries', async () => {
  await withProcessErrorGuard(async () => {
    const world = new SqliteDurableWorld({ bootId: 'boot_inproc_recovery', maxQueueAttempts: 5 });
    const warnings: unknown[][] = [];
    const errors: unknown[][] = [];
    const origWarn = console.warn;
    const origError = console.error;
    console.warn = (...args: unknown[]) => warnings.push(args);
    console.error = (...args: unknown[]) => errors.push(args);

    try {
      const origPrepare = world.db.prepare.bind(world.db);
      // 1 initial attempt + 5 transient retries = 6 consecutive failures to exhaust runQueueWriteWithRetry
      let exhaustCompleteFailuresLeft = 6;
      let exhaustRequeueFailuresLeft = 6;

      world.db.prepare = ((sql: string) => {
        if (sql.includes("SET status = 'completed'") && exhaustCompleteFailuresLeft > 0) {
          exhaustCompleteFailuresLeft -= 1;
          throw makeSqliteError('SQLITE_BUSY: database is locked', 5);
        }
        if (
          sql.includes("SET status = 'pending', available_at = ?") &&
          exhaustRequeueFailuresLeft > 0
        ) {
          exhaustRequeueFailuresLeft -= 1;
          throw makeSqliteError('SQLITE_IOERR: disk I/O error', 10);
        }
        return origPrepare(sql);
      }) as typeof world.db.prepare;

      let completeAttempts = 0;
      let requeueAttempts = 0;
      let releaseSlowHandler!: () => void;
      const slowHandlerGate = new Promise<void>((res) => {
        releaseSlowHandler = res;
      });
      let slowHandlerStartedResolve!: () => void;
      const slowHandlerStarted = new Promise<void>((res) => {
        slowHandlerStartedResolve = res;
      });

      const handler = world.createQueueHandler('__rec_q_', async (msg) => {
        const kind = (msg as { kind: string }).kind;
        if (kind === 'exhaust_complete') {
          completeAttempts += 1;
          return { ok: true };
        }
        if (kind === 'exhaust_requeue') {
          requeueAttempts += 1;
          if (requeueAttempts === 1) {
            throw new Error('force requeueOrFail path');
          }
          return { ok: true };
        }
        if (kind === 'active_in_flight') {
          slowHandlerStartedResolve();
          await slowHandlerGate;
          return { ok: true };
        }
        return { ok: true };
      });
      world.registerHandler('__rec_q_', handler);

      const mComplete = await world.queue('__rec_q_jobs', { kind: 'exhaust_complete' });
      const mRequeue = await world.queue('__rec_q_jobs', { kind: 'exhaust_requeue' });
      const mSlow = await world.queue('__rec_q_jobs', { kind: 'active_in_flight' });

      await slowHandlerStarted;

      // Wait until both exhausted rows recover to pending and eventually reach completed
      const deadline = Date.now() + 10000;
      while (Date.now() < deadline) {
        const r1 = origPrepare('SELECT status FROM fx_world_queue WHERE message_id = ?').get(
          mComplete.messageId,
        ) as { status: string };
        const r2 = origPrepare('SELECT status FROM fx_world_queue WHERE message_id = ?').get(
          mRequeue.messageId,
        ) as { status: string };
        if (r1.status === 'completed' && r2.status === 'completed') {
          break;
        }
        await new Promise((r) => setTimeout(r, 40));
      }

      const rowComplete = origPrepare('SELECT status, attempt FROM fx_world_queue WHERE message_id = ?').get(
        mComplete.messageId,
      ) as { status: string; attempt: number };
      const rowRequeue = origPrepare('SELECT status, attempt FROM fx_world_queue WHERE message_id = ?').get(
        mRequeue.messageId,
      ) as { status: string; attempt: number };
      const rowSlowWhileActive = origPrepare('SELECT status, attempt FROM fx_world_queue WHERE message_id = ?').get(
        mSlow.messageId,
      ) as { status: string; attempt: number };

      assert.equal(exhaustCompleteFailuresLeft, 0);
      assert.equal(exhaustRequeueFailuresLeft, 0);
      assert.equal(rowComplete.status, 'completed');
      assert.ok(completeAttempts >= 2, `Expected recovered redelivery, got ${completeAttempts}`);
      assert.equal(rowRequeue.status, 'completed');
      assert.ok(requeueAttempts >= 2, `Expected recovered requeue delivery, got ${requeueAttempts}`);
      // Active in-flight delivery must NOT have been prematurely reset to pending
      assert.equal(rowSlowWhileActive.status, 'delivering');
      assert.equal(rowSlowWhileActive.attempt, 1);

      releaseSlowHandler();
      await world.flush();

      const rowSlowAfter = origPrepare('SELECT status, attempt FROM fx_world_queue WHERE message_id = ?').get(
        mSlow.messageId,
      ) as { status: string; attempt: number };
      assert.equal(rowSlowAfter.status, 'completed');
      assert.equal(rowSlowAfter.attempt, 1);
      assert.ok(warnings.length >= 2);
      assert.ok(errors.length >= 2);
    } finally {
      console.warn = origWarn;
      console.error = origError;
      await world.close();
    }
  });
});

test('SqliteDurableWorld bounds closedStreams cache size and still rejects evicted closed streams with HTTP 409', async () => {
  const world = new SqliteDurableWorld({ bootId: 'boot_closed_cache' });
  try {
    const runId = world.newSessionId();
    const totalStreams = 1100;
    for (let i = 0; i < totalStreams; i += 1) {
      await world.streams.closeStream(runId, `stream_${i}`);
    }

    const internal = world as unknown as { closedStreams: Set<string> };
    assert.equal(
      internal.closedStreams.size,
      1024,
      `Expected closedStreams cache to stay bounded at 1024, got ${internal.closedStreams.size}`,
    );
    assert.equal(
      internal.closedStreams.has(`${runId}\0stream_0`),
      false,
      'Expected oldest closed stream key to have been evicted from in-memory cache',
    );

    // Writing to evicted closed stream must fall back to stmtSelectStreamMeta and reject with 409
    await assert.rejects(
      async () => {
        await world.streams.write(runId, 'stream_0', 'late-chunk');
      },
      (err: unknown) => err instanceof WorldHttpError && err.status === 409,
    );
    // Re-populating cache on fallback still respects the 1024 cap
    assert.equal(internal.closedStreams.size, 1024);
  } finally {
    await world.close();
  }
});

test('SqliteDurableWorld two-phase CallerIntent ledger marks orphaned in_flight intents as unknown across reboot and blocks blind replay', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'hi0-side-effect-ledger-'));
  const dbPath = join(dir, 'ledger.sqlite');
  const worldBoot1 = new SqliteDurableWorld({ dbPath, bootId: 'boot_1' });
  try {
    // 1. Record a side-effect intent that returns cleanly
    const b1 = worldBoot1.beginSideEffectIntent({
      intentId: 'exec_ok_1',
      sessionId: 'sess_1',
      toolName: 'slack_send_message',
      argsHash: 'hash_ok',
      argsSummary: '{"channel":"#ops","text":"deployed"}',
    });
    assert.equal(b1.decision, 'execute');
    assert.equal(b1.record.outcome, 'in_flight');

    // Concurrent duplicate dispatch while still in_flight is blocked
    const dupInFlight = worldBoot1.beginSideEffectIntent({
      intentId: 'exec_ok_1',
      sessionId: 'sess_1',
      toolName: 'slack_send_message',
      argsHash: 'hash_ok',
      argsSummary: '{"channel":"#ops","text":"deployed"}',
    });
    assert.equal(dupInFlight.decision, 'blocked_in_flight');

    worldBoot1.recordSideEffectOutcome('exec_ok_1', 'returned', { resultSummary: '{"ok":true}' });
    const replayReturned = worldBoot1.beginSideEffectIntent({
      intentId: 'exec_ok_1',
      sessionId: 'sess_1',
      toolName: 'slack_send_message',
      argsHash: 'hash_ok',
      argsSummary: '{"channel":"#ops","text":"deployed"}',
    });
    assert.equal(replayReturned.decision, 'already_returned');

    // 2. Record a side-effect intent that was blocked pre-flight (`not_executed`) -> safe to retry
    worldBoot1.beginSideEffectIntent({
      intentId: 'exec_preflight_1',
      sessionId: 'sess_1',
      toolName: 'hi0_execute',
      argsHash: 'hash_pre',
      argsSummary: '{"code":"..."}',
    });
    worldBoot1.recordSideEffectOutcome('exec_preflight_1', 'not_executed');
    const retryPreflight = worldBoot1.beginSideEffectIntent({
      intentId: 'exec_preflight_1',
      sessionId: 'sess_1',
      toolName: 'hi0_execute',
      argsHash: 'hash_pre',
      argsSummary: '{"code":"..."}',
    });
    assert.equal(retryPreflight.decision, 'execute');
    worldBoot1.recordSideEffectOutcome('exec_preflight_1', 'returned');

    // 3. Simulate crash mid-tool: leave `exec_crashed_1` in `in_flight` on boot_1
    const bCrash = worldBoot1.beginSideEffectIntent({
      intentId: 'exec_crashed_1',
      sessionId: 'sess_1',
      toolName: 'github_push_branch',
      argsHash: 'hash_crash',
      argsSummary: '{"branch":"main"}',
    });
    assert.equal(bCrash.decision, 'execute');
  } finally {
    await worldBoot1.close();
  }

  // Simulate process restart with a fresh bootId
  const worldBoot2 = new SqliteDurableWorld({ dbPath, bootId: 'boot_2' });
  try {
    const unknownRows = worldBoot2.listSideEffectIntents({ sessionId: 'sess_1', outcome: 'unknown' });
    assert.equal(unknownRows.length, 1);
    assert.equal(unknownRows[0]?.intentId, 'exec_crashed_1');
    assert.equal(unknownRows[0]?.toolName, 'github_push_branch');

    // Attempting blind replay on boot_2 MUST be blocked with `blocked_unknown`
    const blocked = worldBoot2.beginSideEffectIntent({
      intentId: 'exec_crashed_1',
      sessionId: 'sess_1',
      toolName: 'github_push_branch',
      argsHash: 'hash_crash',
      argsSummary: '{"branch":"main"}',
    });
    assert.equal(blocked.decision, 'blocked_unknown');

    // Explicit human resolution authorizing retry unlocks execution
    const resolved = worldBoot2.resolveUnknownSideEffectIntent('exec_crashed_1', 'allow_retry');
    assert.equal(resolved?.outcome, 'not_executed');

    const authorizedRetry = worldBoot2.beginSideEffectIntent({
      intentId: 'exec_crashed_1',
      sessionId: 'sess_1',
      toolName: 'github_push_branch',
      argsHash: 'hash_crash',
      argsSummary: '{"branch":"main"}',
    });
    assert.equal(authorizedRetry.decision, 'execute');
    worldBoot2.recordSideEffectOutcome('exec_crashed_1', 'returned', { resultSummary: 'pushed' });
  } finally {
    await worldBoot2.close();
    rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
});

test('ManagedFxDriver enforces CallerIntent + Unknown replay guard on non-idempotent tools while allowing idempotent retries', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'hi0-driver-side-effect-'));
  const dbPath = join(dir, 'driver.sqlite');
  const world1 = new SqliteDurableWorld({ dbPath, bootId: 'drv_boot_1' });
  try {
    // Seed an orphaned in-flight intent from boot_1 as if Hub died during `github_push_branch`
    world1.beginSideEffectIntent({
      intentId: 'call_orphaned_push',
      sessionId: 'sess_drv',
      toolName: 'github_push_branch',
      argsHash: 'h1',
      argsSummary: '{"branch":"release"}',
    });
  } finally {
    await world1.close();
  }

  const world2 = new SqliteDurableWorld({ dbPath, bootId: 'drv_boot_2' });
  try {
    let pushExecutions = 0;
    let readExecutions = 0;
    const driver = new ManagedFxDriver({
      durability: createSqliteDurability(world2),
      sqliteWorld: world2,
      resolveProviderConfig: () => ({
        providerId: 'openai',
        model: 'gpt-5',
        baseUrl: 'http://127.0.0.1:1/v1',
        apiKey: 'sk-test',
        effortMode: 'auto_fast',
      }),
      tools: [
        {
          name: 'github_push_branch',
          description: 'Push branch',
          inputSchema: { type: 'object', properties: {} },
          idempotent: false,
          writes: true,
          execute: async () => {
            pushExecutions += 1;
            return { ok: true, pushed: true };
          },
        },
        {
          name: 'hi0_screenshot',
          description: 'Take screenshot',
          inputSchema: { type: 'object', properties: {} },
          idempotent: true,
          writes: false,
          execute: async () => {
            readExecutions += 1;
            return { ok: true };
          },
        },
      ],
    });

    const wrapped = await (
      driver as unknown as {
        resolveTools: () => Promise<
          Array<{
            name: string;
            execute: (input: unknown, ctx: Record<string, unknown>) => Promise<unknown>;
          }>
        >;
      }
    ).resolveTools();
    const pushTool = wrapped.find((t) => t.name === 'github_push_branch')!;
    const readTool = wrapped.find((t) => t.name === 'hi0_screenshot')!;

    const ac = new AbortController();
    // 1. Orphaned `unknown` intent is blocked WITHOUT invoking underlying tool
    const blockedRes = (await pushTool.execute(
      { branch: 'release' },
      { executionId: 'call_orphaned_push', sessionId: 'sess_drv', signal: ac.signal },
    )) as Record<string, unknown>;
    assert.equal(blockedRes.ok, false);
    assert.equal(blockedRes.replayBlocked, true);
    assert.equal(blockedRes.sideEffectOutcome, 'unknown');
    assert.equal(pushExecutions, 0);

    // 2. Fresh intent executes once, then second invocation with same executionId is blocked (`already_returned`)
    const okRes = (await pushTool.execute(
      { branch: 'feat/x' },
      { executionId: 'call_fresh_push', sessionId: 'sess_drv', signal: ac.signal },
    )) as Record<string, unknown>;
    assert.equal(okRes.ok, true);
    assert.equal(pushExecutions, 1);

    const dupRes = (await pushTool.execute(
      { branch: 'feat/x' },
      { executionId: 'call_fresh_push', sessionId: 'sess_drv', signal: ac.signal },
    )) as Record<string, unknown>;
    assert.equal(dupRes.ok, false);
    assert.equal(dupRes.replayBlocked, true);
    assert.equal(dupRes.sideEffectOutcome, 'returned');
    assert.equal(pushExecutions, 1);

    // 3. Idempotent read tool bypasses side-effect replay guard cleanly
    await readTool.execute({}, { executionId: 'call_read_1', sessionId: 'sess_drv', signal: ac.signal });
    await readTool.execute({}, { executionId: 'call_read_1', sessionId: 'sess_drv', signal: ac.signal });
    assert.equal(readExecutions, 2);

    await driver.close();
  } finally {
    await world2.close();
    rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
});

test('SqliteDurableWorld.quiesceForRestore flushes stream batches, stops timers, awaits in-flight deliveries, and prevents writes to replaced tables', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'hi0-sqlite-world-quiesce-'));
  const dbPath = join(dir, 'quiesce.sqlite');
  const world = new SqliteDurableWorld({
    dbPath,
    streamFlushWindowMs: 50,
    streamFlushMaxBytes: 64 * 1024,
  });

  try {
    const runId = world.newSessionId();
    await world.events.create(runId, { eventType: 'run_created' });

    // Buffer stream chunks with an active flush timer and close another stream to populate closedStreams
    await world.streams.write(runId, 'pending_stream', 'chunk-before-quiesce');
    await world.streams.closeStream(runId, 'closed_stream');

    // Register a queue handler that takes 40ms to respond and returns a requeue delay
    let handlerStarted!: () => void;
    const handlerStartedPromise = new Promise<void>((r) => {
      handlerStarted = r;
    });
    let releaseHandler!: () => void;
    const releaseHandlerPromise = new Promise<void>((r) => {
      releaseHandler = r;
    });
    let deliveryCalls = 0;

    world.registerHandler('q_test_', async () => {
      deliveryCalls += 1;
      handlerStarted();
      await releaseHandlerPromise;
      return Response.json({ timeoutSeconds: 0.05 });
    });

    await world.queue('q_test_1', { hello: 'world' });
    await handlerStartedPromise;

    // Begin quiescing while a delivery is in-flight
    const quiescePromise = world.quiesceForRestore();
    // Release the in-flight handler; because world is paused, it must NOT write back to fx_world_queue
    releaseHandler();
    await quiescePromise;

    // Pending stream chunk was flushed before table replacement
    const preReplaceChunks = (
      world.db
        .prepare('SELECT COUNT(*) AS cnt FROM fx_world_stream_chunks WHERE run_id = ?')
        .get(runId) as { cnt: number }
    ).cnt;
    assert.equal(preReplaceChunks, 1);

    // Replace tables (simulating restore)
    world.db.exec('DELETE FROM fx_world_queue');
    world.db.exec('DELETE FROM fx_world_streams');
    world.db.exec('DELETE FROM fx_world_stream_chunks');

    // Wait longer than the stream flush window & requeue delay to confirm no pre-restore timers write to replaced tables
    await new Promise((r) => setTimeout(r, 120));

    const queueCountAfter = (
      world.db.prepare('SELECT COUNT(*) AS cnt FROM fx_world_queue').get() as { cnt: number }
    ).cnt;
    const chunkCountAfter = (
      world.db.prepare('SELECT COUNT(*) AS cnt FROM fx_world_stream_chunks').get() as { cnt: number }
    ).cnt;
    assert.equal(queueCountAfter, 0);
    assert.equal(chunkCountAfter, 0);
    assert.equal(deliveryCalls, 1);

    // After resumeAfterRestore, closedStreams cache was cleared so the previously closed stream name is writable again
    world.resumeAfterRestore();
    await world.streams.write(runId, 'closed_stream', 'fresh-post-restore-chunk');
    await world.flush();
    const restoredChunks = (
      world.db
        .prepare('SELECT COUNT(*) AS cnt FROM fx_world_stream_chunks WHERE run_id = ? AND stream_name = ?')
        .get(runId, 'closed_stream') as { cnt: number }
    ).cnt;
    assert.equal(restoredChunks, 1);
  } finally {
    await world.close();
    rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
});

test('ManagedFxDriver.resetForRestore clears cached fxSessionIds so subsequent turns re-resolve from SQLite', async () => {
  let resolvedValue = 'wrun_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';
  let resolveCalls = 0;

  const driver = new ManagedFxDriver({
    resolveProviderConfig: () => ({
      providerId: 'openai',
      model: 'gpt-4o-mini',
      baseUrl: 'https://api.openai.com/v1',
      apiKey: 'sk-test',
      effortMode: 'medium',
      oauth: null,
    }),
    resolveFxSessionId: () => {
      resolveCalls += 1;
      return resolvedValue;
    },
    tools: [],
  });

  try {
    const fakeAgent = {
      newSessionId: async () => 'wrun_99999999999999999999999999999999',
    };
    const ensureFxSessionId = (
      driver as unknown as {
        ensureFxSessionId: (sid: string, agent: unknown) => Promise<string>;
      }
    ).ensureFxSessionId.bind(driver);

    assert.equal(driver.hasActiveRuns(), false);

    // First call resolves from persistence and caches in fxSessionIds
    const first = await ensureFxSessionId('sess_restore_1', fakeAgent);
    assert.equal(first, 'wrun_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa');
    assert.equal(resolveCalls, 1);

    // Second call hits cache without re-querying
    const second = await ensureFxSessionId('sess_restore_1', fakeAgent);
    assert.equal(second, 'wrun_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa');
    assert.equal(resolveCalls, 1);

    // Simulate SQLite restore changing the persisted fxSessionId and calling resetForRestore()
    resolvedValue = 'wrun_bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb';
    await driver.resetForRestore();

    const third = await ensureFxSessionId('sess_restore_1', fakeAgent);
    assert.equal(third, 'wrun_bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb');
    assert.equal(resolveCalls, 2);
  } finally {
    await driver.close();
  }
});



