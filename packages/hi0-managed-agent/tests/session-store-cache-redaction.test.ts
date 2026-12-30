import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { SECRET_REDACTION_VERSION } from '../src/secret-redaction.js';
import { ManagedSessionStore, type ProviderSecretStore } from '../src/session-store.js';

test('ManagedSessionStore migrates legacy managed_sessions without redaction_version, redacts version-0 reads, and scrubs retained fields on updateSession', () => {
  const rootDir = mkdtempSync(join(tmpdir(), 'hi0-session-store-sess-migrate-'));
  const dbPath = join(rootDir, 'legacy.sqlite');

  // Seed a legacy database whose managed_sessions table lacks redaction_version
  const rawDb = new DatabaseSync(dbPath);
  try {
    rawDb.exec(`
      CREATE TABLE agents (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        description TEXT NOT NULL,
        system_prompt TEXT NOT NULL,
        is_builtin INTEGER NOT NULL DEFAULT 0,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      );
      CREATE TABLE managed_sessions (
        id TEXT PRIMARY KEY,
        agent_id TEXT NOT NULL REFERENCES agents(id),
        title TEXT NOT NULL,
        status TEXT NOT NULL,
        provider TEXT NOT NULL,
        model TEXT NOT NULL,
        last_message_preview TEXT,
        pending_question_json TEXT,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      );
    `);
    const now = Date.now();
    rawDb
      .prepare(
        `INSERT INTO agents (id, name, description, system_prompt, is_builtin, created_at, updated_at)
         VALUES ('default-operator', 'Operator', 'Default', 'Prompt', 1, ?, ?)`,
      )
      .run(now, now);
    rawDb
      .prepare(
        `INSERT INTO managed_sessions (
          id, agent_id, title, status, provider, model, last_message_preview, pending_question_json, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        'sess_legacy_v0',
        'default-operator',
        'Deploy key sk-proj-legacyTitleSecret1234567890',
        'idle',
        'openai',
        'gpt-5.4',
        'Preview with ghp_1234567890abcdefghij1234567890abcd',
        JSON.stringify({
          requestId: 'req_legacy',
          sessionId: 'sess_legacy_v0',
          createdAt: now,
          questions: [
            {
              id: 'q_legacy',
              question: 'Confirm AIzaSyD-1234567890abcdefghij123456789',
              options: [{ id: 'yes', label: 'Use sk-ant-api03-legacyOptionSecret123456' }],
            },
          ],
        }),
        now,
        now,
      );
  } finally {
    rawDb.close();
  }

  const store = new ManagedSessionStore({ dbPath });
  try {
    // Migration added redaction_version defaulting to 0
    const verRow = store.db
      .prepare('SELECT redaction_version FROM managed_sessions WHERE id = ?')
      .get('sess_legacy_v0') as { redaction_version: number };
    assert.equal(verRow.redaction_version, 0);

    // Version-0 read still applies full regex redaction to title, preview, and pendingQuestion
    const read = store.getSession('sess_legacy_v0');
    assert.ok(read);
    assert.ok(!read.title.includes('sk-proj-legacyTitleSecret1234567890'));
    assert.ok(read.title.includes('[REDACTED]'));
    assert.ok(!read.lastMessagePreview?.includes('ghp_1234567890abcdefghij1234567890abcd'));
    assert.ok(read.lastMessagePreview?.includes('[REDACTED]'));
    assert.ok(!JSON.stringify(read.pendingQuestion).includes('AIzaSyD-1234567890abcdefghij123456789'));
    assert.ok(!JSON.stringify(read.pendingQuestion).includes('sk-ant-api03-legacyOptionSecret123456'));

    // Updating only status on a version-0 row must scrub retained fields before stamping SECRET_REDACTION_VERSION
    const updated = store.updateSession('sess_legacy_v0', { status: 'running' });
    assert.ok(updated);
    assert.equal(updated.status, 'running');

    const persisted = store.db
      .prepare(
        'SELECT title, last_message_preview, pending_question_json, redaction_version FROM managed_sessions WHERE id = ?',
      )
      .get('sess_legacy_v0') as {
      title: string;
      last_message_preview: string | null;
      pending_question_json: string | null;
      redaction_version: number;
    };
    assert.equal(persisted.redaction_version, SECRET_REDACTION_VERSION);
    assert.ok(!persisted.title.includes('sk-proj-legacyTitleSecret1234567890'));
    assert.ok(!persisted.last_message_preview?.includes('ghp_1234567890abcdefghij1234567890abcd'));
    assert.ok(!persisted.pending_question_json?.includes('AIzaSyD-1234567890abcdefghij123456789'));
    assert.ok(!persisted.pending_question_json?.includes('sk-ant-api03-legacyOptionSecret123456'));
  } finally {
    store.close();
    rmSync(rootDir, { recursive: true, force: true });
  }
});

test('ManagedSessionStore getSession caches summaries, clones against caller mutation, and enforces bounded capacity', () => {
  const store = new ManagedSessionStore();
  try {
    const created = store.createSession({
      title: 'Cached session',
      budget: { maxSteps: 10, maxSpendUsd: 2.5 },
    });
    const verRow = store.db
      .prepare('SELECT redaction_version FROM managed_sessions WHERE id = ?')
      .get(created.id) as { redaction_version: number };
    assert.equal(verRow.redaction_version, SECRET_REDACTION_VERSION);

    store.updateSession(created.id, {
      pendingQuestion: {
        requestId: 'req_1',
        sessionId: created.id,
        createdAt: Date.now(),
        questions: [
          {
            id: 'q1',
            question: 'Pick one',
            options: [{ id: 'a', label: 'Alpha' }],
          },
        ],
      },
    });
    store.recordSessionUsage(created.id, {
      usage: { inputTokens: 100, outputTokens: 50 },
      stepsDelta: 1,
    });

    // Populate cache and mutate every nested field on the returned object
    const first = store.getSession(created.id)!;
    assert.equal(first.title, 'Cached session');
    first.title = 'MUTATED_BY_CALLER';
    first.usage!.inputTokens = 999999;
    first.budget!.maxSteps = 999;
    first.pendingQuestion!.questions[0]!.question = 'MUTATED_PROMPT';
    first.pendingQuestion!.questions[0]!.options![0]!.label = 'MUTATED_OPTION';

    // Directly alter SQLite behind the store's back to prove getSession serves from cache without querying SQLite
    store.db
      .prepare('UPDATE managed_sessions SET title = ? WHERE id = ?')
      .run('BYPASSED_SQLITE_TITLE', created.id);

    const second = store.getSession(created.id)!;
    assert.equal(second.title, 'Cached session');
    assert.equal(second.usage?.inputTokens, 100);
    assert.equal(second.budget?.maxSteps, 10);
    assert.equal(second.pendingQuestion?.questions[0]?.question, 'Pick one');
    assert.equal(second.pendingQuestion?.questions[0]?.options?.[0]?.label, 'Alpha');

    // Bounded capacity (> 256 sessions) evicts oldest entry so it reloads from SQLite on miss
    for (let i = 0; i < 260; i += 1) {
      const s = store.createSession({ title: `Evict ${i}`, emitEvent: false });
      assert.equal(store.getSession(s.id)?.title, `Evict ${i}`);
    }
    const reloaded = store.getSession(created.id)!;
    assert.equal(reloaded.title, 'BYPASSED_SQLITE_TITLE');
  } finally {
    store.close();
  }
});

test('ManagedSessionStore invalidates session summary cache on all write and lifecycle operations', () => {
  const store = new ManagedSessionStore();
  try {
    const sess = store.createSession({ title: 'Initial title' });
    assert.equal(store.getSession(sess.id)?.title, 'Initial title');

    // 1. updateSession invalidates
    store.updateSession(sess.id, { title: 'Updated title', status: 'running' });
    assert.equal(store.getSession(sess.id)?.title, 'Updated title');
    assert.equal(store.getSession(sess.id)?.status, 'running');

    // 2. recordSessionUsage invalidates (both prompt-tokens > 0 and prompt-tokens === 0 branches)
    store.recordSessionUsage(sess.id, {
      usage: { inputTokens: 120, outputTokens: 30 },
      estimatedCostUsd: 0.01,
      stepsDelta: 1,
    });
    assert.equal(store.getSession(sess.id)?.usage?.inputTokens, 120);
    assert.equal(store.getSession(sess.id)?.stepCount, 1);

    store.recordSessionUsage(sess.id, {
      usage: { inputTokens: 0, outputTokens: 40 },
      stepsDelta: 1,
    });
    assert.equal(store.getSession(sess.id)?.usage?.outputTokens, 70);
    assert.equal(store.getSession(sess.id)?.stepCount, 2);

    // 3. appendMessage invalidates preview
    store.appendMessage({
      sessionId: sess.id,
      role: 'assistant',
      text: 'Fresh preview text from assistant',
    });
    assert.equal(store.getSession(sess.id)?.lastMessagePreview, 'Fresh preview text from assistant');

    // 4. recoverInterruptedSessions clears cache
    store.updateSession(sess.id, { status: 'waiting_question' });
    assert.equal(store.getSession(sess.id)?.status, 'waiting_question');
    const recovered = store.recoverInterruptedSessions();
    assert.equal(recovered, 1);
    assert.equal(store.getSession(sess.id)?.status, 'idle');

    // 5. deleteSession invalidates
    assert.equal(store.deleteSession(sess.id), true);
    assert.equal(store.getSession(sess.id), null);
  } finally {
    store.close();
  }
});

test('ManagedSessionStore clears cached summaries on credential rotation and skips caching while secretStore is warming up', () => {
  let vaultReady = false;
  let vaultSecret = '';
  const secretStore: ProviderSecretStore = {
    handles: (pid) => pid === 'openai',
    isReady: () => vaultReady,
    get: (pid) => (pid === 'openai' && vaultReady && vaultSecret ? vaultSecret : null),
    set: (_pid, val) => {
      vaultSecret = val;
    },
    delete: () => {
      vaultSecret = '';
    },
    listSecrets: () => (vaultReady && vaultSecret ? [vaultSecret] : []),
  };

  const store = new ManagedSessionStore({ secretStore });
  try {
    const warmupOpaqueSecret = 'opaque-vault-warmup-secret-991122';
    const sess = store.createSession({
      title: `Session mentioning ${warmupOpaqueSecret}`,
    });
    store.updateSession(sess.id, {
      lastMessagePreview: `Preview with ${warmupOpaqueSecret}`,
      pendingQuestion: {
        requestId: 'req_warm',
        sessionId: sess.id,
        createdAt: Date.now(),
        questions: [{ id: 'q_warm', question: `Prompt with ${warmupOpaqueSecret}` }],
      },
    });

    // While secretStore is warming up (isReady() === false), getSession must NOT populate cache
    const duringWarmup = store.getSession(sess.id)!;
    assert.ok(duringWarmup.title.includes(warmupOpaqueSecret));

    // Once vault unlocks and exposes warmupOpaqueSecret, getSession must redact immediately (no stale cache hit)
    vaultSecret = warmupOpaqueSecret;
    vaultReady = true;
    const afterWarmup = store.getSession(sess.id)!;
    assert.ok(!afterWarmup.title.includes(warmupOpaqueSecret));
    assert.ok(afterWarmup.title.includes('[REDACTED]'));
    assert.ok(!afterWarmup.lastMessagePreview?.includes(warmupOpaqueSecret));
    assert.ok(!afterWarmup.pendingQuestion?.questions[0]?.question.includes(warmupOpaqueSecret));

    // Now test credential rotation: create & cache a versioned session containing a future opaque key
    const rotatedOpaqueKey = 'opaque-rotated-provider-credential-445566';
    const sess2 = store.createSession({
      title: `Title with ${rotatedOpaqueKey}`,
    });
    store.updateSession(sess2.id, {
      lastMessagePreview: `Preview with ${rotatedOpaqueKey}`,
      pendingQuestion: {
        requestId: 'req_rot',
        sessionId: sess2.id,
        createdAt: Date.now(),
        questions: [{ id: 'q_rot', question: `Question with ${rotatedOpaqueKey}` }],
      },
    });

    // Populate cache BEFORE adding rotatedOpaqueKey to provider_credentials
    const beforeRotation = store.getSession(sess2.id)!;
    assert.ok(beforeRotation.title.includes(rotatedOpaqueKey));

    // Add the new key; invalidateRawSecretsCache() must clear sessionSummaryCache too
    store.updateProviderConfig({
      activeProvider: 'anthropic',
      apiKey: rotatedOpaqueKey,
    });

    const afterRotation = store.getSession(sess2.id)!;
    assert.ok(!afterRotation.title.includes(rotatedOpaqueKey));
    assert.ok(afterRotation.title.includes('[REDACTED]'));
    assert.ok(!afterRotation.lastMessagePreview?.includes(rotatedOpaqueKey));
    assert.ok(!afterRotation.pendingQuestion?.questions[0]?.question.includes(rotatedOpaqueKey));
  } finally {
    store.close();
  }
});

test('ManagedSessionStore invalidates session summary cache when another SQLite connection modifies the database', () => {
  const rootDir = mkdtempSync(join(tmpdir(), 'hi0-session-store-ext-write-'));
  const dbPath = join(rootDir, 'shared.sqlite');
  const store = new ManagedSessionStore({ dbPath });
  const sideDb = new DatabaseSync(dbPath);
  try {
    const sess = store.createSession({ title: 'Initial title' });
    assert.equal(store.getSession(sess.id)?.status, 'idle');

    // Modify managed_sessions from a separate SQLite connection
    sideDb
      .prepare('UPDATE managed_sessions SET status = ?, title = ? WHERE id = ?')
      .run('running', 'Updated externally', sess.id);

    // PRAGMA data_version increments on external writes, invalidating the cache automatically
    const refreshed = store.getSession(sess.id)!;
    assert.equal(refreshed.status, 'running');
    assert.equal(refreshed.title, 'Updated externally');
  } finally {
    sideDb.close();
    store.close();
    rmSync(rootDir, { recursive: true, force: true });
  }
});
