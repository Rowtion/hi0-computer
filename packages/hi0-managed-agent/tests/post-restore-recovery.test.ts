import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import type { FxAgent } from 'libfx';
import {
  BackgroundPreCompactor,
  ManagedDuplexSidecar,
  ManagedFxDriver,
  ManagedOAuthRefreshCoordinator,
  openManagedSqliteDb,
  SqliteDurableWorld,
  type ManagedOAuthCredentials,
  type ManagedOAuthProviderId,
  type ManagedResolvedProviderConfig,
} from '../src/index.js';

function createTempDb(label: string) {
  const dir = mkdtempSync(join(tmpdir(), `hi0-post-restore-${label}-`));
  const dbPath = join(dir, 'test.sqlite');
  const db = openManagedSqliteDb(dbPath);
  return {
    db,
    dbPath,
    cleanup: () => {
      try {
        db.close();
      } catch {
        // ignore
      }
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

test('SqliteDurableWorld.recoverAfterRestore recovers foreign and matching boot_id delivering rows and in_flight side-effect intents, and resumeAfterRestore drains them', async () => {
  const { db, dbPath, cleanup } = createTempDb('world');
  const world = new SqliteDurableWorld({ db, dbPath });
  try {
    const delivered: string[] = [];
    world.registerHandler('test-q', async (req: Request) => {
      const payload = (await req.json()) as { id?: string };
      delivered.push(String(payload?.id ?? ''));
      return new Response('ok', { status: 200 });
    });

    await world.quiesceForRestore();
    const now = Date.now();

    // Insert delivering rows with foreign boot_id, matching boot_id, and NULL boot_id
    db.prepare(
      `INSERT INTO fx_world_queue (message_id, queue_name, idempotency_key, payload_json, status, attempt, available_at, boot_id, created_at, updated_at)
       VALUES (?, 'test-q', NULL, ?, 'delivering', 1, ?, ?, ?, ?)`,
    ).run('msg_foreign', JSON.stringify({ id: 'foreign' }), now, 'boot_foreign_999', now, now);

    db.prepare(
      `INSERT INTO fx_world_queue (message_id, queue_name, idempotency_key, payload_json, status, attempt, available_at, boot_id, created_at, updated_at)
       VALUES (?, 'test-q', NULL, ?, 'delivering', 1, ?, ?, ?, ?)`,
    ).run('msg_same', JSON.stringify({ id: 'same' }), now, world.bootId, now, now);

    db.prepare(
      `INSERT INTO fx_world_queue (message_id, queue_name, idempotency_key, payload_json, status, attempt, available_at, boot_id, created_at, updated_at)
       VALUES (?, 'test-q', NULL, ?, 'delivering', 1, ?, NULL, ?, ?)`,
    ).run('msg_null', JSON.stringify({ id: 'null_boot' }), now, now, now);

    // Insert side-effect intents: foreign in_flight, matching in_flight, and already returned
    db.prepare(
      `INSERT INTO fx_side_effect_ledger (intent_id, session_id, tool_name, args_hash, args_summary, outcome, boot_id, result_summary, error_message, created_at, updated_at)
       VALUES (?, 'sess_1', 'send_email', 'h1', '{}', 'in_flight', ?, NULL, NULL, ?, ?)`,
    ).run('intent_foreign', 'boot_foreign_999', now, now);

    db.prepare(
      `INSERT INTO fx_side_effect_ledger (intent_id, session_id, tool_name, args_hash, args_summary, outcome, boot_id, result_summary, error_message, created_at, updated_at)
       VALUES (?, 'sess_1', 'send_email', 'h2', '{}', 'in_flight', ?, NULL, NULL, ?, ?)`,
    ).run('intent_same', world.bootId, now, now);

    db.prepare(
      `INSERT INTO fx_side_effect_ledger (intent_id, session_id, tool_name, args_hash, args_summary, outcome, boot_id, result_summary, error_message, created_at, updated_at)
       VALUES (?, 'sess_1', 'send_email', 'h3', '{}', 'returned', ?, 'ok', NULL, ?, ?)`,
    ).run('intent_returned', 'boot_foreign_999', now, now);

    const recovered = world.recoverAfterRestore();
    assert.equal(recovered.recoveredQueueDeliveries, 3);
    assert.equal(recovered.recoveredSideEffectIntents, 2);

    const queueRows = db
      .prepare(`SELECT message_id, status, boot_id FROM fx_world_queue ORDER BY message_id ASC`)
      .all() as Array<{ message_id: string; status: string; boot_id: string | null }>;
    for (const row of queueRows) {
      assert.equal(row.status, 'pending');
      assert.equal(row.boot_id, null);
    }

    const ledgerRows = (
      db
        .prepare(`SELECT intent_id, outcome FROM fx_side_effect_ledger ORDER BY intent_id ASC`)
        .all() as Array<{ intent_id: string; outcome: string }>
    ).map((r) => ({ intent_id: r.intent_id, outcome: r.outcome }));
    assert.deepEqual(ledgerRows, [
      { intent_id: 'intent_foreign', outcome: 'unknown' },
      { intent_id: 'intent_returned', outcome: 'returned' },
      { intent_id: 'intent_same', outcome: 'unknown' },
    ]);

    world.resumeAfterRestore();
    const deadline = Date.now() + 2_000;
    while (delivered.length < 3 && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 15));
    }
    assert.deepEqual(delivered.sort(), ['foreign', 'null_boot', 'same']);
  } finally {
    await world.close();
    cleanup();
  }
});

test('ManagedOAuthRefreshCoordinator.resetAll clears cached tokens, aborts in-flight refreshes, bumps generations, and notifies subscribers', async () => {
  let abortObserved = false;
  let refreshedCallbackCalls = 0;
  let releaseFetch!: () => void;
  const fetchStarted = new Promise<void>((resolve) => {
    releaseFetch = resolve;
  });

  const coordinator = new ManagedOAuthRefreshCoordinator({
    timeoutMs: 5_000,
    fetchImpl: async (_input: string | URL | Request, init?: RequestInit) => {
      releaseFetch();
      return await new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener('abort', () => {
          abortObserved = true;
          reject(init.signal?.reason ?? new Error('aborted'));
        });
      });
    },
    onCredentialsRefreshed: () => {
      refreshedCallbackCalls += 1;
    },
  });

  const notifications: Array<{ providerId: ManagedOAuthProviderId; creds: ManagedOAuthCredentials | null }> = [];
  coordinator.subscribe((providerId, creds) => {
    notifications.push({ providerId, creds });
  });

  coordinator.setCredentials(
    'codex',
    {
      accessToken: 'tok_codex_1',
      refreshToken: 'ref_codex_1',
      accountId: 'acct_codex_1',
      expiresAt: Date.now() + 60_000,
    },
    { source: 'sign_in' },
  );
  coordinator.setCredentials(
    'grok',
    { accessToken: 'tok_grok_1', refreshToken: 'ref_grok_1', expiresAt: Date.now() + 60_000 },
    { source: 'sign_in' },
  );
  assert.equal(coordinator.getCredentials('codex')?.accessToken, 'tok_codex_1');
  assert.equal(coordinator.getCredentials('grok')?.accessToken, 'tok_grok_1');

  const inflightRefresh = coordinator.refresh('codex', {
    accessToken: 'tok_codex_old',
    refreshToken: 'ref_codex_1',
    accountId: 'acct_codex_1',
    expiresAt: Date.now() - 1_000,
  });
  await fetchStarted;

  notifications.length = 0;
  coordinator.resetAll();

  assert.equal(coordinator.getCredentials('codex'), null);
  assert.equal(coordinator.getCredentials('grok'), null);
  assert.equal(abortObserved, true);

  await assert.rejects(inflightRefresh);
  assert.equal(refreshedCallbackCalls, 0);

  const notifiedProviders = new Set(notifications.filter((n) => n.creds === null).map((n) => n.providerId));
  assert.equal(notifiedProviders.has('codex'), true);
  assert.equal(notifiedProviders.has('grok'), true);
});

test('BackgroundPreCompactor.clear discards all ready summaries and aborts all in-flight jobs', async () => {
  let resolveSlowLlm!: (summary: string) => void;
  const slowLlmPromise = new Promise<string>((resolve) => {
    resolveSlowLlm = resolve;
  });

  const compactor = new BackgroundPreCompactor({ takeReadyTimeoutMs: 500 });

  await compactor.schedule('sess_ready', {
    mode: 'standard',
    messages: [
      { seq: 1, message: { id: 'm1', sessionId: 'sess_ready', role: 'user', text: 'hello', createdAt: 1 } },
      { seq: 2, message: { id: 'm2', sessionId: 'sess_ready', role: 'assistant', text: 'world', createdAt: 2 } },
    ],
  });
  assert.equal(compactor.hasReady('sess_ready'), true);

  const inflightJob = compactor.schedule('sess_inflight', {
    mode: 'standard',
    messages: [
      { seq: 1, message: { id: 'm3', sessionId: 'sess_inflight', role: 'user', text: 'long task', createdAt: 1 } },
      { seq: 2, message: { id: 'm4', sessionId: 'sess_inflight', role: 'assistant', text: 'working', createdAt: 2 } },
    ],
    llmSummarize: () => slowLlmPromise,
  });

  const waiterPromise = compactor.takeReady('sess_inflight', 2);
  await new Promise((r) => setTimeout(r, 10));

  compactor.clear();

  assert.equal(compactor.hasReady('sess_ready'), false);
  const readyOutcome = await compactor.takeReady('sess_ready', 2);
  assert.equal(readyOutcome.hit, false);
  assert.equal(readyOutcome.staleReason, 'no_cached_summary');

  const waiterOutcome = await waiterPromise;
  assert.equal(waiterOutcome.hit, false);
  assert.equal(waiterOutcome.staleReason, 'invalidated');

  resolveSlowLlm('stale summary');
  const jobResult = await inflightJob;
  assert.equal(jobResult, null);
  assert.equal(compactor.hasReady('sess_inflight'), false);
});

test('ManagedFxDriver.resetForRestore closes active and retiring agents and creates a fresh agent on next turn', async () => {
  const createdAgents: Array<{ id: number; closed: boolean }> = [];
  const config: ManagedResolvedProviderConfig = {
    providerId: 'anthropic',
    model: 'claude-sonnet-4-20250514',
    apiKey: 'sk-ant-test',
    baseUrl: 'https://api.anthropic.com',
    effortMode: 'auto_fast',
  };
  const driver = new ManagedFxDriver({
    tools: [],
    resolveProviderConfig: () => config,
    emitEvent: () => undefined,
    createAgent: () => {
      const record = { id: createdAgents.length + 1, closed: false };
      createdAgents.push(record);
      return {
        close: async () => {
          record.closed = true;
        },
        sessions: {
          create: async () => ({ id: `fx_${record.id}` }),
          get: async () => null,
        },
      } as unknown as FxAgent;
    },
  });

  try {
    const ensureAgent = (
      driver as unknown as {
        ensureFxAgent: (cfg: ManagedResolvedProviderConfig, tools: unknown[]) => Promise<FxAgent>;
      }
    ).ensureFxAgent.bind(driver);

    const firstAgent = await ensureAgent(config, []);
    assert.equal(createdAgents.length, 1);
    assert.equal(createdAgents[0]!.closed, false);

    const sameAgent = await ensureAgent(config, []);
    assert.equal(sameAgent, firstAgent);
    assert.equal(createdAgents.length, 1);

    await driver.resetForRestore();
    assert.equal(createdAgents[0]!.closed, true);

    const secondAgent = await ensureAgent(config, []);
    assert.notEqual(secondAgent, firstAgent);
    assert.equal(createdAgents.length, 2);
    assert.equal(createdAgents[1]!.closed, false);
  } finally {
    await driver.close();
  }
});

test('ManagedDuplexSidecar.resetForRestore aborts active queries, clears latestConfig, and closes active agent generations', async () => {
  const createdAgents: Array<{ id: number; closed: boolean }> = [];
  const config: ManagedResolvedProviderConfig = {
    providerId: 'anthropic',
    model: 'claude-sonnet-4-20250514',
    apiKey: 'sk-ant-test',
    baseUrl: 'https://api.anthropic.com',
    effortMode: 'auto_fast',
  };
  const sidecar = new ManagedDuplexSidecar({
    resolveProviderConfig: () => config,
    buildSnapshot: () => ({
      sessionId: 'sess_1',
      status: 'idle',
      isRunning: false,
      recentMessages: [],
      activeToolTraces: [],
      capturedAt: Date.now(),
    }),
    createAgent: () => {
      const record = { id: createdAgents.length + 1, closed: false };
      createdAgents.push(record);
      return {
        close: async () => {
          record.closed = true;
        },
        sessions: {
          create: async () => ({ id: `sc_${record.id}` }),
        },
      } as unknown as FxAgent;
    },
  });

  try {
    const internal = sidecar as unknown as {
      ensureSidecarAgent: (cfg: ManagedResolvedProviderConfig) => Promise<FxAgent>;
      activeQueries: Map<string, AbortController>;
      latestConfig: ManagedResolvedProviderConfig | null;
    };

    const firstAgent = await internal.ensureSidecarAgent(config);
    assert.equal(createdAgents.length, 1);
    assert.equal(createdAgents[0]!.closed, false);
    assert.notEqual(internal.latestConfig, null);

    const activeCtrl = new AbortController();
    internal.activeQueries.set('ask:test', activeCtrl);

    await sidecar.resetForRestore();

    assert.equal(activeCtrl.signal.aborted, true);
    assert.equal(internal.activeQueries.size, 0);
    assert.equal(internal.latestConfig, null);
    assert.equal(createdAgents[0]!.closed, true);

    const secondAgent = await internal.ensureSidecarAgent(config);
    assert.notEqual(secondAgent, firstAgent);
    assert.equal(createdAgents.length, 2);
    assert.equal(createdAgents[1]!.closed, false);
  } finally {
    await sidecar.close();
  }
});
