import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import type { ManagedSessionEvent } from '@hi0/protocol';
import {
  DEFAULT_AGENT_BLUEPRINT_ID,
  ManagedSessionStore,
  SqliteDurableWorld,
  maskApiKey,
  openManagedSqliteDb,
  type ProviderOAuthSecretPair,
  type ProviderSecretStore,
} from '../src/index.ts';

test('ManagedSessionStore enforces 0o700/0o600 SQLite permissions and never leaks raw secrets in public config, messages, or events', () => {
  const rootDir = mkdtempSync(join(tmpdir(), 'hi0-session-store-sec-'));
  const vaultSubdir = join(rootDir, 'secure-db');
  const dbPath = join(vaultSubdir, 'managed-agent.sqlite');

  const rawAnthropicKey = 'sk-ant-test-fixture-not-real-9876543210abcd';
  const rawShortSecret = 'shortKey99';
  const rawOAuthAccess = 'oauth_access_token_fixture_value_xyz123456';
  const rawOAuthRefresh = 'oauth_refresh_token_fixture_value_abc987654';

  const store = new ManagedSessionStore({ dbPath });
  try {
    if (process.platform !== 'win32') {
      const dirMode = statSync(vaultSubdir).mode & 0o777;
      const fileMode = statSync(dbPath).mode & 0o777;
      assert.equal(dirMode, 0o700);
      assert.equal(fileMode, 0o600);
    }

    // Default operator blueprint is seeded automatically
    const defaultAgent = store.getAgent();
    assert.ok(defaultAgent);
    assert.equal(defaultAgent.id, DEFAULT_AGENT_BLUEPRINT_ID);
    assert.equal(defaultAgent.isBuiltin, true);

    // Mask helper checks
    assert.equal(maskApiKey(rawShortSecret), '••••••••');
    const maskedLong = maskApiKey(rawAnthropicKey);
    assert.ok(maskedLong && maskedLong.includes('••••'));
    assert.equal(maskedLong.includes(rawAnthropicKey), false);

    // Save Anthropic API key & OpenAI short key & Codex OAuth credentials
    const pubAfterAnthropic = store.updateProviderConfig({
      activeProvider: 'anthropic',
      model: 'claude-sonnet-5-5',
      apiKey: rawAnthropicKey,
      effortMode: 'auto_fast',
    });
    assert.equal(pubAfterAnthropic.activeProvider, 'anthropic');
    assert.equal(pubAfterAnthropic.hasApiKey, true);
    assert.equal(pubAfterAnthropic.maskedApiKey, maskedLong);

    store.updateProviderConfig({
      provider: 'openai',
      apiKey: rawShortSecret,
      model: 'gpt-6.3-astra',
    });

    store.setOAuthCredentials('codex', {
      accessToken: rawOAuthAccess,
      refreshToken: rawOAuthRefresh,
      accountLabel: 'operator@example.invalid',
      expiresAt: Date.now() + 3600_000,
      setActive: false,
    });

    if (process.platform !== 'win32' && existsSync(`${dbPath}-wal`)) {
      assert.equal(statSync(`${dbPath}-wal`).mode & 0o777, 0o600);
    }

    // Internal host resolver sees exact credentials
    const internalAnthropic = store.getProviderCredentials('anthropic');
    assert.equal(internalAnthropic.apiKey, rawAnthropicKey);
    const internalCodex = store.getProviderCredentials('codex');
    assert.equal(internalCodex.oauth?.accessToken, rawOAuthAccess);
    assert.equal(internalCodex.oauth?.refreshToken, rawOAuthRefresh);

    // Public projections NEVER leak any raw secret string
    const publicCfgJson = JSON.stringify(store.getPublicConfig());
    const statusJson = JSON.stringify(store.getStatusResponse());
    for (const secret of [rawAnthropicKey, rawShortSecret, rawOAuthAccess, rawOAuthRefresh]) {
      assert.equal(publicCfgJson.includes(secret), false, `Public config leaked ${secret}`);
      assert.equal(statusJson.includes(secret), false, `Status response leaked ${secret}`);
    }
    assert.equal(store.getPublicConfig().configuredProviders.codex?.oauthConnected, true);
    assert.equal(
      store.getPublicConfig().configuredProviders.codex?.oauthAccountLabel,
      'operator@example.invalid',
    );

    // Live EventEmitter + DB persistence also scrub accidental raw secrets in errors/messages
    const observedEvents: ManagedSessionEvent[] = [];
    const unsubscribe = store.subscribe((ev) => observedEvents.push(ev));

    const session = store.createSession({
      title: `Audit ${rawAnthropicKey} and ${rawOAuthAccess}`,
    });
    assert.match(session.id, /^wrun_[0-9a-f]{32}$/);
    assert.equal(session.title.includes(rawAnthropicKey), false);
    assert.equal(session.title.includes(rawOAuthAccess), false);

    const msg = store.appendMessage({
      sessionId: session.id,
      role: 'user',
      text: `Debug failure with key ${rawAnthropicKey} and token ${rawOAuthAccess}`,
      mode: 'prompt',
    });
    assert.equal(msg.text.includes(rawAnthropicKey), false);
    assert.equal(msg.text.includes(rawOAuthAccess), false);
    assert.ok(msg.text.includes('[REDACTED]'));

    const asstWithToolSecrets = store.appendMessage({
      sessionId: session.id,
      role: 'assistant',
      text: 'Checked credentials.',
      toolTraces: [
        {
          callId: 'tc_sec_1',
          toolName: 'shell',
          status: 'completed',
          startedAt: 100,
          endedAt: 120,
          inputPreview: `curl -H "x-api-key: ${rawAnthropicKey}"`,
          outputPreview: `refresh=${rawOAuthRefresh}`,
        },
      ],
    });
    store.updateMessage(asstWithToolSecrets.id, {
      toolTraces: [
        {
          callId: 'tc_sec_1',
          toolName: 'shell',
          status: 'completed',
          startedAt: 100,
          endedAt: 130,
          inputPreview: `key=${rawShortSecret}`,
          outputPreview: `token=${rawOAuthAccess} / ${rawOAuthRefresh}`,
        },
      ],
    });
    store.updateSession(session.id, {
      pendingQuestion: {
        requestId: 'qreq_sec_1',
        sessionId: session.id,
        createdAt: 140,
        questions: [
          {
            id: 'q1',
            question: `Rotate ${rawAnthropicKey} or ${rawOAuthAccess}?`,
            allowFreeForm: true,
          },
        ],
      },
    });

    const failedEvent = store.appendEvent({
      type: 'turn.failed',
      sessionId: session.id,
      error: `Upstream 401 for Bearer ${rawOAuthAccess} / ${rawShortSecret}`,
    });
    unsubscribe();

    const allEventsJson = JSON.stringify({
      status: store.getStatusResponse(),
      sessions: store.listSessions(),
      failedEvent,
      observedEvents,
      replayed: store.listEventsAfter(0),
      detail: store.getSessionDetail(session.id),
    });
    for (const secret of [rawAnthropicKey, rawShortSecret, rawOAuthAccess, rawOAuthRefresh]) {
      assert.equal(allEventsJson.includes(secret), false, `Events or messages leaked ${secret}`);
    }

    // Disconnect OAuth, test custom relay profiles + probe persistence + deleteProvider fallback
    const customRelaySecret = 'sk-relay-super-secret-token-77665544';
    store.recordProviderProbe('custom:claude-relay-hk', {
      models: ['claude-sonnet-5-5', 'claude-fable-5-2'],
      latencyMs: 138,
    });
    const { profile, config: cfgWithRelay } = store.upsertCustomProfile({
      id: 'custom:claude-relay-hk',
      label: 'Claude Relay HK',
      protocol: 'anthropic-messages',
      baseUrl: 'https://relay.example.com/v1',
      model: 'claude-sonnet-5-5',
      apiKey: customRelaySecret,
      setActive: true,
    });
    assert.equal(profile.id, 'custom:claude-relay-hk');
    assert.equal(profile.protocol, 'anthropic-messages');
    assert.equal(profile.lastLatencyMs, 138);
    assert.deepEqual(profile.models, ['claude-sonnet-5-5', 'claude-fable-5-2']);
    assert.equal(cfgWithRelay.activeProvider, 'custom:claude-relay-hk');
    assert.equal(JSON.stringify(cfgWithRelay).includes(customRelaySecret), false);

    // Deleting active custom profile falls back activeProvider to a remaining configured provider
    const afterDelete = store.deleteProvider('custom:claude-relay-hk');
    assert.equal(afterDelete.deleted, true);
    assert.equal(
      ['codex', 'openai', 'anthropic'].includes(afterDelete.config.activeProvider),
      true,
    );
    assert.equal(afterDelete.config.customProfiles?.length, 0);

    // Pre-save probe on 'custom' inside "+ Add Relay" drawer transfers cleanly to newly minted custom:<slug>
    store.recordProviderProbe('custom', {
      models: ['claude-sonnet-5-5', 'claude-opus-5-5'],
      latencyMs: 92,
    });
    const { profile: tokyoProfile } = store.upsertCustomProfile({
      label: 'Tokyo Relay',
      protocol: 'anthropic-messages',
      baseUrl: 'https://tokyo.example.com/v1',
      model: 'claude-sonnet-5-5',
      apiKey: customRelaySecret,
      setActive: true,
    });
    assert.equal(tokyoProfile.id, 'custom:tokyo-relay');
    assert.equal(tokyoProfile.lastLatencyMs, 92);
    assert.deepEqual(tokyoProfile.models, ['claude-sonnet-5-5', 'claude-opus-5-5']);
    store.deleteProvider('custom:tokyo-relay');

    store.clearOAuthCredentials('codex');
    assert.equal(store.getPublicConfig().configuredProviders.codex?.oauthConnected, false);
    store.updateProviderConfig({ activeProvider: 'anthropic', provider: 'anthropic', clearApiKey: true });
    assert.equal(store.getPublicConfig().hasApiKey, false);
  } finally {
    store.close();
    rmSync(rootDir, { recursive: true, force: true });
  }
});

test('ManagedSessionStore shares single WAL DB with SqliteDurableWorld, supports monotonic event replay, and recovers interrupted sessions on restart', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'hi0-session-store-shared-'));
  const dbPath = join(dir, 'shared.sqlite');

  try {
    const sharedDb = openManagedSqliteDb(dbPath);
    const world = new SqliteDurableWorld({ db: sharedDb, dbPath, bootId: 'boot_shared_1' });
    const store = new ManagedSessionStore({ db: sharedDb, dbPath });

    store.updateProviderConfig({
      activeProvider: 'ollama',
      model: 'qwen4:35b-a3b',
    });
    assert.equal(store.isProviderConfigured('ollama'), true);

    const s1 = store.createSession({ title: 'New Session' });
    const s2 = store.createSession({ title: 'Second Task' });

    const s1Events: ManagedSessionEvent[] = [];
    const unsubS1 = store.subscribe((ev) => s1Events.push(ev), { sessionId: s1.id });

    // First user prompt auto-derives session title from 'New Session'
    store.appendMessage({
      sessionId: s1.id,
      role: 'user',
      text: 'Build an interactive SVG chart in /workspace',
      mode: 'prompt',
    });
    assert.equal(store.getSession(s1.id)?.title, 'Build an interactive SVG chart in /workspace');

    const assistantMsg = store.appendMessage({
      sessionId: s1.id,
      role: 'assistant',
      text: 'Working on it...',
      thought: 'Checking files first',
      toolTraces: [
        {
          callId: 'tc_1',
          toolName: 'read_file',
          status: 'completed',
          startedAt: 100,
          endedAt: 120,
          outputPreview: 'index.html',
        },
      ],
    });
    store.updateMessage(assistantMsg.id, {
      text: 'Created chart.svg in /workspace!',
      stopReason: 'end_turn',
    });

    const seqBeforeDeltas = store.getLatestEventSeq();
    const e1 = store.appendEvent({
      type: 'text.delta',
      sessionId: s1.id,
      delta: 'Created ',
    });
    const e2 = store.appendEvent({
      type: 'text.delta',
      sessionId: s2.id,
      delta: 'Other session delta',
    });
    const e3 = store.appendEvent({
      type: 'question.asked',
      sessionId: s1.id,
      question: {
        requestId: 'qreq_1',
        sessionId: s1.id,
        questions: [{ id: 'theme', question: 'Pick palette' }],
        createdAt: Date.now(),
      },
    });
    assert.ok(e1.seq < e2.seq && e2.seq < e3.seq);

    // Per-session subscription only received s1 events
    unsubS1();
    assert.equal(
      s1Events.every((ev) => ev.sessionId === s1.id),
      true,
    );
    assert.equal(s1Events.length, 2);

    // Replay after seq filtered by sessionId vs all sessions
    const replayedS1 = store.listEventsAfter(seqBeforeDeltas, s1.id);
    assert.deepEqual(
      replayedS1.map((ev) => ev.seq),
      [e1.seq, e3.seq],
    );
    const replayedAll = store.listEventsAfter(seqBeforeDeltas);
    assert.deepEqual(
      replayedAll.map((ev) => ev.seq),
      [e1.seq, e2.seq, e3.seq],
    );

    // Leave s1 in waiting_question state before simulated crash/close
    store.updateSession(s1.id, {
      status: 'waiting_question',
      pendingQuestion: {
        requestId: 'qreq_1',
        sessionId: s1.id,
        questions: [{ id: 'theme', question: 'Pick palette' }],
        createdAt: Date.now(),
      },
    });
    assert.equal(store.getActiveSession()?.id, s1.id);

    store.close();
    await world.close();
    sharedDb.close();

    // Reopen store on disk: interrupted `waiting_question` session recovers cleanly to `idle`
    const reopened = new ManagedSessionStore({ dbPath });
    const recoveredS1 = reopened.getSessionDetail(s1.id);
    assert.ok(recoveredS1);
    assert.equal(recoveredS1.status, 'idle');
    assert.equal(recoveredS1.pendingQuestion, undefined);
    assert.equal(recoveredS1.messages.length, 2);
    assert.equal(recoveredS1.messages[1]!.text, 'Created chart.svg in /workspace!');
    assert.equal(recoveredS1.messages[1]!.toolTraces?.[0]?.toolName, 'read_file');

    // Deleting s2 removes its messages and events
    assert.equal(reopened.deleteSession(s2.id), true);
    assert.equal(reopened.getSession(s2.id), null);
    assert.equal(reopened.listEventsAfter(0, s2.id).length, 0);

    reopened.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('ManagedSessionStore invalidates cached secret list synchronously on API key, OAuth, and vault mutations', () => {
  const vaultedSecrets = new Map<string, string>();
  const store = new ManagedSessionStore({
    secretStore: {
      handles: (pid) => pid === 'gemini',
      get: (pid) => vaultedSecrets.get(pid) ?? null,
      set: (pid, secret) => {
        vaultedSecrets.set(pid, secret);
      },
      delete: (pid) => {
        vaultedSecrets.delete(pid);
      },
    },
  });

  try {
    const session = store.createSession({ title: 'Secret Cache Test' });
    const keyV1 = 'customKeyAlpha_111111';
    const keyV2 = 'customKeyBravo_222222';
    const oauthV1 = 'oauthTokAlpha_333333';
    const oauthV2 = 'oauthTokBravo_444444';
    const geminiV1 = 'geminiVaultTok_555555';
    const geminiV2 = 'geminiVaultTok_666666';

    // Prime empty cache
    const initial = store.appendEvent({
      type: 'text.delta',
      sessionId: session.id,
      delta: `before ${keyV1}`,
    });
    assert.equal(initial.type, 'text.delta');
    assert.equal(initial.delta, `before ${keyV1}`);

    // 1. Add API key -> immediately scrubbed on very next event
    store.updateProviderConfig({ provider: 'openai', apiKey: keyV1 });
    const afterAddKey = store.appendEvent({
      type: 'text.delta',
      sessionId: session.id,
      delta: `leak=${keyV1}`,
    });
    assert.equal(afterAddKey.type, 'text.delta');
    assert.equal(afterAddKey.delta, 'leak=[REDACTED]');

    // 2. Rotate API key -> new key scrubbed immediately, old key no longer in cache
    store.updateProviderConfig({ provider: 'openai', apiKey: keyV2 });
    const afterRotateKey = store.appendEvent({
      type: 'text.delta',
      sessionId: session.id,
      delta: `old=${keyV1} new=${keyV2}`,
    });
    assert.equal(afterRotateKey.type, 'text.delta');
    assert.equal(afterRotateKey.delta, `old=${keyV1} new=[REDACTED]`);

    // 3. Delete provider -> deleted key no longer scrubbed
    store.deleteProvider('openai');
    const afterDeleteKey = store.appendEvent({
      type: 'text.delta',
      sessionId: session.id,
      delta: `removed=${keyV2}`,
    });
    assert.equal(afterDeleteKey.type, 'text.delta');
    assert.equal(afterDeleteKey.delta, `removed=${keyV2}`);

    // 4. Add, rotate, and clear OAuth token -> immediate invalidation
    store.setOAuthCredentials('codex', { accessToken: oauthV1, setActive: false });
    const afterAddOAuth = store.appendEvent({
      type: 'text.delta',
      sessionId: session.id,
      delta: `tok=${oauthV1}`,
    });
    assert.equal(afterAddOAuth.type, 'text.delta');
    assert.equal(afterAddOAuth.delta, 'tok=[REDACTED]');

    store.setOAuthCredentials('codex', { accessToken: oauthV2, setActive: false });
    const afterRotateOAuth = store.appendEvent({
      type: 'text.delta',
      sessionId: session.id,
      delta: `old=${oauthV1} new=${oauthV2}`,
    });
    assert.equal(afterRotateOAuth.type, 'text.delta');
    assert.equal(afterRotateOAuth.delta, `old=${oauthV1} new=[REDACTED]`);

    store.clearOAuthCredentials('codex');
    const afterClearOAuth = store.appendEvent({
      type: 'text.delta',
      sessionId: session.id,
      delta: `cleared=${oauthV2}`,
    });
    assert.equal(afterClearOAuth.type, 'text.delta');
    assert.equal(afterClearOAuth.delta, `cleared=${oauthV2}`);

    // 5. Vaulted gemini key add + rotate + clear -> immediate invalidation
    store.updateProviderConfig({ provider: 'gemini', apiKey: geminiV1 });
    const afterAddGemini = store.appendEvent({
      type: 'text.delta',
      sessionId: session.id,
      delta: `gem=${geminiV1}`,
    });
    assert.equal(afterAddGemini.type, 'text.delta');
    assert.equal(afterAddGemini.delta, 'gem=[REDACTED]');

    store.updateProviderConfig({ provider: 'gemini', apiKey: geminiV2 });
    const afterRotateGemini = store.appendEvent({
      type: 'text.delta',
      sessionId: session.id,
      delta: `old=${geminiV1} new=${geminiV2}`,
    });
    assert.equal(afterRotateGemini.type, 'text.delta');
    assert.equal(afterRotateGemini.delta, `old=${geminiV1} new=[REDACTED]`);
  } finally {
    store.close();
  }
});

test('ManagedSessionStore coalesces deltas in exact causal order, scrubs split secrets, and keeps 2000-token turns under 150 rows', () => {
  const dir = mkdtempSync(join(tmpdir(), 'hi0-session-coalesce-'));
  const dbPath = join(dir, 'coalesce.sqlite');
  const rawSecret = 'secretSplitAcrossChunks_998877';

  const store = new ManagedSessionStore({
    dbPath,
    deltaCoalesceWindowMs: 5_000,
    deltaCoalesceMaxBytes: 2048,
  });

  try {
    store.updateProviderConfig({ provider: 'anthropic', apiKey: rawSecret, setActive: true });
    const session = store.createSession({ title: 'Causal Coalescing' });
    const seqStart = store.getLatestEventSeq(session.id);

    const observed: ManagedSessionEvent[] = [];
    const unsub = store.subscribe((ev) => observed.push(ev), { sessionId: session.id });

    // Interleaved thought.delta -> text.delta (with split secret) -> tool.started -> text.delta -> turn.completed
    store.appendEvent({ type: 'turn.started', sessionId: session.id, turnId: 'turn_1' });
    store.enqueueDeltaEvent({
      type: 'thought.delta',
      sessionId: session.id,
      turnId: 'turn_1',
      messageId: 'asst_1',
      delta: 'Plan: ',
    });
    store.enqueueDeltaEvent({
      type: 'thought.delta',
      sessionId: session.id,
      turnId: 'turn_1',
      messageId: 'asst_1',
      delta: 'check workspace.',
    });
    store.enqueueDeltaEvent({
      type: 'text.delta',
      sessionId: session.id,
      turnId: 'turn_1',
      messageId: 'asst_1',
      delta: 'Using key secretSplitAcross',
    });
    store.enqueueDeltaEvent({
      type: 'text.delta',
      sessionId: session.id,
      turnId: 'turn_1',
      messageId: 'asst_1',
      delta: 'Chunks_998877 now.',
    });
    // Boundary event must flush pending thought.delta and text.delta synchronously before committing
    store.appendEvent({
      type: 'tool.started',
      sessionId: session.id,
      turnId: 'turn_1',
      tool: {
        callId: 'tc_1',
        toolName: 'read_file',
        status: 'running',
        startedAt: Date.now(),
      },
    });
    store.enqueueDeltaEvent({
      type: 'text.delta',
      sessionId: session.id,
      turnId: 'turn_1',
      messageId: 'asst_1',
      delta: 'Done ',
    });
    store.enqueueDeltaEvent({
      type: 'text.delta',
      sessionId: session.id,
      turnId: 'turn_1',
      messageId: 'asst_1',
      delta: 'reading!',
    });
    store.appendEvent({
      type: 'turn.completed',
      sessionId: session.id,
      turnId: 'turn_1',
      stopReason: 'end_turn',
      status: 'idle',
    });
    unsub();

    assert.deepEqual(
      observed.map((e) => e.type),
      ['turn.started', 'thought.delta', 'text.delta', 'tool.started', 'text.delta', 'turn.completed'],
    );
    for (let i = 1; i < observed.length; i += 1) {
      assert.ok(observed[i - 1]!.seq < observed[i]!.seq, 'seq must be strictly monotonic');
    }
    assert.equal(
      (observed[1] as Extract<ManagedSessionEvent, { type: 'thought.delta' }>).delta,
      'Plan: check workspace.',
    );
    assert.equal(
      (observed[2] as Extract<ManagedSessionEvent, { type: 'text.delta' }>).delta,
      'Using key [REDACTED] now.',
    );
    assert.equal(
      (observed[4] as Extract<ManagedSessionEvent, { type: 'text.delta' }>).delta,
      'Done reading!',
    );

    const replayed = store.listEventsAfter(seqStart, session.id);
    assert.deepEqual(replayed, observed);

    // 2,000-token turn generates < 150 rows and replays completely within default LIMIT 500
    const seqBefore2k = store.getLatestEventSeq(session.id);
    let expected2k = '';
    store.appendEvent({ type: 'turn.started', sessionId: session.id, turnId: 'turn_2k' });
    for (let i = 0; i < 2000; i += 1) {
      const piece = `tok${i % 50} `;
      expected2k += piece;
      store.enqueueDeltaEvent({
        type: 'text.delta',
        sessionId: session.id,
        turnId: 'turn_2k',
        messageId: 'asst_2k',
        delta: piece,
      });
    }
    // Replay mid-turn (before turn.completed) must flush pending tail synchronously
    const replayed2k = store.listEventsAfter(seqBefore2k, session.id);
    assert.ok(replayed2k.length < 150, `Expected < 150 rows for 2000 tokens, got ${replayed2k.length}`);
    const joined2k = replayed2k
      .filter((e): e is Extract<ManagedSessionEvent, { type: 'text.delta' }> => e.type === 'text.delta')
      .map((e) => e.delta)
      .join('');
    assert.equal(joined2k, expected2k);

    // Unflushed delta before close() must be persisted durably on shutdown
    const seqBeforeClose = store.getLatestEventSeq(session.id);
    store.enqueueDeltaEvent({
      type: 'sidecar.delta',
      sessionId: session.id,
      queryId: 'q_shutdown',
      delta: 'flushed-on-close',
    });
    store.close();

    const reopened = new ManagedSessionStore({ dbPath });
    try {
      const afterReopen = reopened.listEventsAfter(seqBeforeClose, session.id);
      assert.equal(afterReopen.length, 1);
      assert.equal(afterReopen[0]?.type, 'sidecar.delta');
      assert.equal(
        (afterReopen[0] as Extract<ManagedSessionEvent, { type: 'sidecar.delta' }>).delta,
        'flushed-on-close',
      );
    } finally {
      reopened.close();
    }
  } finally {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('ManagedSessionStore vaults all BYOK keys, custom relay keys, and OAuth tokens without plaintext in SQLite and migrates legacy rows', () => {
  const dir = mkdtempSync(join(tmpdir(), 'hi0-session-store-vault-all-'));
  const dbPath = join(dir, 'managed-agent.sqlite');

  const apiKeys = new Map<string, string>();
  const oauthPairs = new Map<string, ProviderOAuthSecretPair>();
  const allProviderSecretStore: ProviderSecretStore = {
    handles: () => true,
    get: (pid) => apiKeys.get(pid) ?? null,
    set: (pid, secret) => {
      apiKeys.set(pid, secret);
    },
    delete: (pid) => {
      apiKeys.delete(pid);
    },
    getOAuth: (pid) => oauthPairs.get(pid) ?? null,
    setOAuth: (pid, pair) => {
      oauthPairs.set(pid, { ...pair });
    },
    deleteOAuth: (pid) => {
      oauthPairs.delete(pid);
    },
    listSecrets: () => {
      const out: string[] = [];
      for (const v of apiKeys.values()) out.push(v);
      for (const pair of oauthPairs.values()) {
        out.push(pair.accessToken);
        if (pair.refreshToken) out.push(pair.refreshToken);
      }
      return out;
    },
  };

  const openaiKey = 'sk-openai-vault-regression-0001';
  const anthropicKey = 'sk-ant-vault-regression-0002';
  const relayKey = 'sk-relay-vault-regression-0003';
  const codexAccess = 'codex_oauth_access_regression_0004';
  const codexRefresh = 'codex_oauth_refresh_regression_0005';
  const grokAccess = 'grok_oauth_access_regression_0006';
  const grokRefresh = 'grok_oauth_refresh_regression_0007';

  try {
    // Phase 1: Write all provider types through a vault-backed ManagedSessionStore
    const store = new ManagedSessionStore({ dbPath, secretStore: allProviderSecretStore });
    try {
      store.updateProviderConfig({ provider: 'openai', apiKey: openaiKey, setActive: false });
      store.updateProviderConfig({ provider: 'anthropic', apiKey: anthropicKey, setActive: false });
      const { profile } = store.upsertCustomProfile({
        label: 'Vaulted Relay',
        protocol: 'openai-chat-completions',
        baseUrl: 'https://relay.invalid/v1',
        model: 'relay-model',
        apiKey: relayKey,
        setActive: false,
      });
      store.setOAuthCredentials('codex', {
        accessToken: codexAccess,
        refreshToken: codexRefresh,
        accountLabel: 'codex-user@example.com',
        expiresAt: Date.now() + 3600_000,
        setActive: false,
      });
      store.setOAuthCredentials('grok', {
        accessToken: grokAccess,
        refreshToken: grokRefresh,
        accountLabel: 'grok-user@example.com',
        setActive: false,
      });

      // Assert SQLite columns are strictly NULL for all rows
      const rawRows = store.db
        .prepare(
          'SELECT provider_id, api_key, oauth_access_token, oauth_refresh_token FROM provider_credentials',
        )
        .all() as Array<{
        provider_id: string;
        api_key: string | null;
        oauth_access_token: string | null;
        oauth_refresh_token: string | null;
      }>;
      assert.ok(rawRows.length >= 5);
      for (const row of rawRows) {
        assert.equal(row.api_key, null, `api_key must be NULL in SQLite for ${row.provider_id}`);
        assert.equal(
          row.oauth_access_token,
          null,
          `oauth_access_token must be NULL in SQLite for ${row.provider_id}`,
        );
        assert.equal(
          row.oauth_refresh_token,
          null,
          `oauth_refresh_token must be NULL in SQLite for ${row.provider_id}`,
        );
      }

      // Round-trip reads resolve from vault
      assert.equal(store.getProviderCredentials('openai').apiKey, openaiKey);
      assert.equal(store.getProviderCredentials('anthropic').apiKey, anthropicKey);
      assert.equal(store.getProviderCredentials(profile.id).apiKey, relayKey);
      assert.equal(store.getProviderCredentials('codex').oauth?.accessToken, codexAccess);
      assert.equal(store.getProviderCredentials('codex').oauth?.refreshToken, codexRefresh);
      assert.equal(store.getProviderCredentials('grok').oauth?.accessToken, grokAccess);
      assert.equal(store.getProviderCredentials('grok').oauth?.refreshToken, grokRefresh);
      assert.equal(store.isProviderConfigured('codex'), true);
      assert.equal(store.isProviderConfigured('grok'), true);

      const pub = store.getPublicConfig();
      assert.equal(pub.configuredProviders.openai?.hasApiKey, true);
      assert.equal(pub.configuredProviders.anthropic?.hasApiKey, true);
      assert.equal(pub.configuredProviders[profile.id]?.hasApiKey, true);
      assert.equal(pub.configuredProviders.codex?.oauthConnected, true);
      assert.equal(pub.configuredProviders.grok?.oauthConnected, true);

      // collectRawSecrets redacts every vaulted secret in events
      const session = store.createSession({ title: 'Redaction check' });
      const ev = store.appendEvent({
        type: 'text.delta',
        sessionId: session.id,
        delta: `${openaiKey} ${anthropicKey} ${relayKey} ${codexAccess} ${codexRefresh} ${grokAccess} ${grokRefresh}`,
      });
      assert.equal(ev.type, 'text.delta');
      for (const secret of [
        openaiKey,
        anthropicKey,
        relayKey,
        codexAccess,
        codexRefresh,
        grokAccess,
        grokRefresh,
      ]) {
        assert.equal(ev.delta.includes(secret), false, `Secret must be redacted from events: ${secret}`);
      }

      // clearOAuthCredentials removes vaulted OAuth tokens
      store.clearOAuthCredentials('grok');
      assert.equal(oauthPairs.has('grok'), false);
      assert.equal(store.getProviderCredentials('grok').oauth, undefined);
      assert.equal(store.getPublicConfig().configuredProviders.grok?.oauthConnected, false);

      // deleteProvider removes both vaulted API key and vaulted OAuth tokens
      store.deleteProvider('openai');
      assert.equal(apiKeys.has('openai'), false);
      store.deleteProvider('codex');
      assert.equal(oauthPairs.has('codex'), false);
      store.deleteProvider(profile.id);
      assert.equal(apiKeys.has(profile.id), false);
    } finally {
      store.close();
    }

    // Phase 2: Legacy plaintext SQLite rows are migrated to vault and scrubbed on open
    const legacyDbPath = join(dir, 'legacy.sqlite');
    const legacyApiKey = 'sk-legacy-plaintext-openai-8888';
    const legacyRelayKey = 'sk-legacy-plaintext-relay-9999';
    const legacyOAuthAccess = 'legacy_plaintext_oauth_access_7777';
    const legacyOAuthRefresh = 'legacy_plaintext_oauth_refresh_6666';

    const unvaultedStore = new ManagedSessionStore({ dbPath: legacyDbPath });
    try {
      unvaultedStore.updateProviderConfig({ provider: 'openai', apiKey: legacyApiKey, setActive: false });
      unvaultedStore.upsertCustomProfile({
        id: 'custom:legacy-relay',
        label: 'Legacy Relay',
        protocol: 'openai-chat-completions',
        baseUrl: 'https://legacy.invalid/v1',
        model: 'legacy-model',
        apiKey: legacyRelayKey,
        setActive: false,
      });
      unvaultedStore.setOAuthCredentials('codex', {
        accessToken: legacyOAuthAccess,
        refreshToken: legacyOAuthRefresh,
        accountLabel: 'legacy@example.com',
        setActive: false,
      });
    } finally {
      unvaultedStore.close();
    }

    // Reopen with vault attached -> eager migration + scrub + VACUUM + WAL checkpoint
    apiKeys.clear();
    oauthPairs.clear();
    const migratedStore = new ManagedSessionStore({
      dbPath: legacyDbPath,
      secretStore: allProviderSecretStore,
    });
    try {
      assert.equal(migratedStore.getProviderCredentials('openai').apiKey, legacyApiKey);
      assert.equal(migratedStore.getProviderCredentials('custom:legacy-relay').apiKey, legacyRelayKey);
      assert.equal(migratedStore.getProviderCredentials('codex').oauth?.accessToken, legacyOAuthAccess);
      assert.equal(migratedStore.getProviderCredentials('codex').oauth?.refreshToken, legacyOAuthRefresh);

      const rows = migratedStore.db
        .prepare(
          'SELECT provider_id, api_key, oauth_access_token, oauth_refresh_token FROM provider_credentials',
        )
        .all() as Array<{
        provider_id: string;
        api_key: string | null;
        oauth_access_token: string | null;
        oauth_refresh_token: string | null;
      }>;
      for (const row of rows) {
        assert.equal(row.api_key, null);
        assert.equal(row.oauth_access_token, null);
        assert.equal(row.oauth_refresh_token, null);
      }
    } finally {
      migratedStore.close();
    }

    // Verify raw SQLite & WAL files on disk contain zero legacy plaintext secrets
    for (const suffix of ['', '-wal', '-shm']) {
      const candidate = `${legacyDbPath}${suffix}`;
      if (!existsSync(candidate)) continue;
      const bytes = readFileSync(candidate);
      for (const secret of [legacyApiKey, legacyRelayKey, legacyOAuthAccess, legacyOAuthRefresh]) {
        assert.equal(
          bytes.includes(Buffer.from(secret, 'utf8')),
          false,
          `Legacy plaintext secret must be scrubbed from ${candidate}`,
        );
      }
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('ManagedSessionStore.deleteProvider clears external secretStore with or without a SQLite credential row', () => {
  const vaultedSecrets = new Map<string, string>();
  const secretStore = {
    handles: (pid: string) => pid === 'gemini',
    get: (pid: string) => vaultedSecrets.get(pid) ?? null,
    set: (pid: string, secret: string) => {
      vaultedSecrets.set(pid, secret);
    },
    delete: (pid: string) => {
      vaultedSecrets.delete(pid);
    },
  };
  const store = new ManagedSessionStore({ secretStore });

  try {
    const session = store.createSession({ title: 'Vault Delete Regression' });
    const geminiKeyWithRow = 'geminiVaultTok_row_000001';
    const geminiKeyVaultOnly = 'geminiVaultTok_only_000002';

    // Case 1: Both SQLite provider_credentials row and external secretStore entry exist
    store.updateProviderConfig({
      provider: 'openai',
      apiKey: 'sk-inert-fallback-000001',
      setActive: false,
    });
    const cfgBefore = store.updateProviderConfig({
      provider: 'gemini',
      apiKey: geminiKeyWithRow,
      setActive: true,
    });
    assert.equal(cfgBefore.activeProvider, 'gemini');
    assert.equal(cfgBefore.configuredProviders.gemini?.hasApiKey, true);
    assert.equal(secretStore.get('gemini'), geminiKeyWithRow);
    assert.equal(store.isProviderConfigured('gemini'), true);

    const scrubbedBefore = store.appendEvent({
      type: 'text.delta',
      sessionId: session.id,
      delta: `key=${geminiKeyWithRow}`,
    });
    assert.equal(scrubbedBefore.type, 'text.delta');
    assert.equal(scrubbedBefore.delta, 'key=[REDACTED]');

    const delWithRow = store.deleteProvider('gemini');
    assert.equal(delWithRow.deleted, true);
    assert.equal(secretStore.get('gemini'), null);
    assert.equal(delWithRow.config.configuredProviders.gemini, undefined);
    assert.equal(store.isProviderConfigured('gemini'), false);
    assert.equal(delWithRow.config.activeProvider, 'openai');

    // Raw secret cache was invalidated synchronously on delete
    const unredactedAfter = store.appendEvent({
      type: 'text.delta',
      sessionId: session.id,
      delta: `after=${geminiKeyWithRow}`,
    });
    assert.equal(unredactedAfter.type, 'text.delta');
    assert.equal(unredactedAfter.delta, `after=${geminiKeyWithRow}`);

    // Case 2: Only external secretStore holds the key (no provider_credentials row in SQLite)
    secretStore.set('gemini', geminiKeyVaultOnly);
    assert.equal(store.getPublicConfig().configuredProviders.gemini?.hasApiKey, true);
    assert.equal(store.isProviderConfigured('gemini'), true);

    const delVaultOnly = store.deleteProvider('gemini');
    assert.equal(delVaultOnly.deleted, true);
    assert.equal(secretStore.get('gemini'), null);
    assert.equal(delVaultOnly.config.configuredProviders.gemini, undefined);
    assert.equal(store.isProviderConfigured('gemini'), false);

    // Case 3: Deleting again when neither SQLite row nor vault holds a key returns deleted: false
    const delAbsent = store.deleteProvider('gemini');
    assert.equal(delAbsent.deleted, false);
    assert.equal(secretStore.get('gemini'), null);
    assert.equal(delAbsent.config.configuredProviders.gemini, undefined);
  } finally {
    store.close();
  }
});

test('ManagedSessionStore survives transient vault failure during startup legacy migration and completes scrub after recovery', () => {
  const dir = mkdtempSync(join(tmpdir(), 'hi0-session-store-locked-boot-'));
  const dbPath = join(dir, 'legacy-locked.sqlite');
  const legacyOpenaiKey = 'sk-legacy-locked-boot-key-1234';

  try {
    const seedStore = new ManagedSessionStore({ dbPath });
    try {
      seedStore.updateProviderConfig({
        provider: 'openai',
        apiKey: legacyOpenaiKey,
        setActive: true,
      });
    } finally {
      seedStore.close();
    }

    let locked = true;
    const vaulted = new Map<string, string>();
    const flakySecretStore: ProviderSecretStore = {
      isPersistent: true,
      handles: () => true,
      get: (pid) => (locked ? null : (vaulted.get(pid) ?? null)),
      set: (pid, secret) => {
        if (locked) {
          throw new Error('Keychain locked');
        }
        vaulted.set(pid, secret);
      },
      delete: (pid) => {
        vaulted.delete(pid);
      },
    };

    // 1. Opening store while vault is locked must NOT throw, and must keep legacy SQLite key intact
    const bootWhileLocked = new ManagedSessionStore({ dbPath, secretStore: flakySecretStore });
    try {
      assert.equal(bootWhileLocked.getProviderCredentials('openai').apiKey, legacyOpenaiKey);
      const rawBefore = bootWhileLocked.db
        .prepare('SELECT api_key FROM provider_credentials WHERE provider_id = ?')
        .get('openai') as { api_key: string | null } | undefined;
      assert.equal(rawBefore?.api_key, legacyOpenaiKey);

      // 2. Once unlocked, reading migrates into vault and scrubs SQLite to NULL
      locked = false;
      assert.equal(bootWhileLocked.getProviderCredentials('openai').apiKey, legacyOpenaiKey);
      assert.equal(vaulted.get('openai'), legacyOpenaiKey);
      const rawAfter = bootWhileLocked.db
        .prepare('SELECT api_key FROM provider_credentials WHERE provider_id = ?')
        .get('openai') as { api_key: string | null } | undefined;
      assert.equal(rawAfter?.api_key, null);
    } finally {
      bootWhileLocked.close();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('ManagedSessionStore binds FTS5 rowid to message seq across append, update, delete, and search', () => {
  const store = new ManagedSessionStore();
  try {
    const hasFts = Boolean(
      store.db
        .prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'managed_messages_fts'")
        .get(),
    );
    if (!hasFts) return;

    const getSeq = (messageId: string): number =>
      (
        store.db
          .prepare('SELECT seq FROM managed_messages WHERE id = ?')
          .get(messageId) as { seq: number }
      ).seq;

    const s1 = store.createSession({ title: 'Session One' });
    const s2 = store.createSession({ title: 'Session Two' });

    // Insert a sidecar message first so seq=1 is skipped in FTS5 and subsequent seq values
    // would diverge from implicit FTS5 auto-assigned rowids if rowid were not explicitly bound.
    const sidecarMsg = store.appendMessage({
      sessionId: s1.id,
      role: 'user',
      text: 'sidecar invisible query',
      sidecar: true,
    });
    const m1 = store.appendMessage({
      sessionId: s1.id,
      role: 'user',
      text: 'alpha draft architecture notes',
    });
    const m2 = store.appendMessage({
      sessionId: s2.id,
      role: 'assistant',
      text: 'beta baseline 東京ホテル予約',
    });
    const sidecarSeq = getSeq(sidecarMsg.id);
    const m1Seq = getSeq(m1.id);
    const m2Seq = getSeq(m2.id);

    const ftsRows = (
      store.db
        .prepare('SELECT rowid, CAST(message_seq AS INTEGER) AS message_seq, session_id FROM managed_messages_fts ORDER BY rowid ASC')
        .all() as Array<{ rowid: number; message_seq: number; session_id: string }>
    ).map((r) => ({ rowid: r.rowid, message_seq: r.message_seq, session_id: r.session_id }));
    assert.deepEqual(ftsRows, [
      { rowid: m1Seq, message_seq: m1Seq, session_id: s1.id },
      { rowid: m2Seq, message_seq: m2Seq, session_id: s2.id },
    ]);
    assert.ok(ftsRows.every((r) => r.rowid !== sidecarSeq));

    // Update message text: old FTS entry deleted by rowid and reinserted with same rowid = seq
    store.updateMessage(m1.id, { text: 'omega finalized 架构设计' });
    assert.equal(store.searchMessageHistory({ query: 'alpha', limit: 5 }).length, 0);
    const omegaHits = store.searchMessageHistory({ query: 'omega', limit: 5 });
    assert.equal(omegaHits.length, 1);
    assert.equal(omegaHits[0]!.messageId, m1.id);
    const cjkHits = store.searchMessageHistory({ query: '架构设计', limit: 5 });
    assert.equal(cjkHits.length, 1);
    assert.equal(cjkHits[0]!.messageId, m1.id);

    const rowAfterUpdate = store.db
      .prepare('SELECT rowid, CAST(message_seq AS INTEGER) AS message_seq FROM managed_messages_fts WHERE rowid = ?')
      .get(m1Seq) as { rowid: number; message_seq: number } | undefined;
    assert.deepEqual(
      rowAfterUpdate ? { rowid: rowAfterUpdate.rowid, message_seq: rowAfterUpdate.message_seq } : undefined,
      { rowid: m1Seq, message_seq: m1Seq },
    );

    // Updating to punctuation-only removes the FTS row; updating again reinserts with rowid = seq
    store.updateMessage(m1.id, { text: '...' });
    assert.equal(
      store.db.prepare('SELECT rowid FROM managed_messages_fts WHERE rowid = ?').get(m1Seq),
      undefined,
    );
    store.updateMessage(m1.id, { text: 'restored searchable payload' });
    assert.equal(store.searchMessageHistory({ query: 'restored', limit: 5 }).length, 1);
    const rowAfterRestore = store.db
      .prepare('SELECT rowid, CAST(message_seq AS INTEGER) AS message_seq FROM managed_messages_fts WHERE rowid = ?')
      .get(m1Seq) as { rowid: number; message_seq: number } | undefined;
    assert.deepEqual(
      rowAfterRestore ? { rowid: rowAfterRestore.rowid, message_seq: rowAfterRestore.message_seq } : undefined,
      { rowid: m1Seq, message_seq: m1Seq },
    );

    // Delete s1: purges s1 FTS rows by rowid while leaving s2 intact
    assert.equal(store.deleteSession(s1.id), true);
    assert.equal(store.searchMessageHistory({ query: 'restored', limit: 5 }).length, 0);
    const remainingFts = (
      store.db
        .prepare('SELECT rowid, CAST(message_seq AS INTEGER) AS message_seq, session_id FROM managed_messages_fts')
        .all() as Array<{ rowid: number; message_seq: number; session_id: string }>
    ).map((r) => ({ rowid: r.rowid, message_seq: r.message_seq, session_id: r.session_id }));
    assert.deepEqual(remainingFts, [{ rowid: m2Seq, message_seq: m2Seq, session_id: s2.id }]);
    assert.equal(store.searchMessageHistory({ query: 'beta', limit: 5 }).length, 1);
  } finally {
    store.close();
  }
});

test('ManagedSessionStore migrates unaligned legacy FTS5 rows once on startup and skips rebuild thereafter', () => {
  const dir = mkdtempSync(join(tmpdir(), 'hi0-session-store-fts-migrate-'));
  const dbPath = join(dir, 'legacy-fts.sqlite');
  try {
    const seedStore = new ManagedSessionStore({ dbPath });
    let s1Id: string;
    let s2Id: string;
    let m1Id: string;
    let m1Seq: number;
    let m2Seq: number;
    try {
      const hasFts = Boolean(
        seedStore.db
          .prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'managed_messages_fts'")
          .get(),
      );
      if (!hasFts) return;

      const s1 = seedStore.createSession({ title: 'Legacy One' });
      const s2 = seedStore.createSession({ title: 'Legacy Two' });
      s1Id = s1.id;
      s2Id = s2.id;

      seedStore.appendMessage({
        sessionId: s1.id,
        role: 'user',
        text: 'sidecar ignored note',
        sidecar: true,
      });
      const m1 = seedStore.appendMessage({
        sessionId: s1.id,
        role: 'user',
        text: 'legacy searchable alpha 东京酒店',
      });
      const m2 = seedStore.appendMessage({
        sessionId: s2.id,
        role: 'assistant',
        text: 'legacy searchable beta',
      });
      m1Id = m1.id;
      m1Seq = (
        seedStore.db.prepare('SELECT seq FROM managed_messages WHERE id = ?').get(m1.id) as {
          seq: number;
        }
      ).seq;
      m2Seq = (
        seedStore.db.prepare('SELECT seq FROM managed_messages WHERE id = ?').get(m2.id) as {
          seq: number;
        }
      ).seq;

      // Simulate a legacy DB: clear migration marker and insert unaligned FTS5 rowids
      seedStore.db.prepare("DELETE FROM managed_settings WHERE key = 'fts5_rowid_seq_version'").run();
      seedStore.db.exec('DELETE FROM managed_messages_fts');
      seedStore.db
        .prepare(
          `INSERT INTO managed_messages_fts (rowid, indexed_text, message_seq, session_id, role, created_at)
           VALUES (?, ?, ?, ?, ?, ?)`,
        )
        .run(m1Seq + 500, 'legacy searchable alpha', m1Seq, s1.id, 'user', Date.now());
      seedStore.db
        .prepare(
          `INSERT INTO managed_messages_fts (rowid, indexed_text, message_seq, session_id, role, created_at)
           VALUES (?, ?, ?, ?, ?, ?)`,
        )
        .run(m2Seq + 500, 'legacy searchable beta', m2Seq, s2.id, 'assistant', Date.now());
    } finally {
      seedStore.close();
    }

    // First open triggers one-time migration inside savepoint and sets version marker
    const migratedStore = new ManagedSessionStore({ dbPath });
    let markerUpdatedAt = 0;
    try {
      const marker = migratedStore.db
        .prepare("SELECT value, updated_at FROM managed_settings WHERE key = 'fts5_rowid_seq_version'")
        .get() as { value: string; updated_at: number } | undefined;
      assert.equal(marker?.value, '1');
      markerUpdatedAt = marker!.updated_at;

      const alignedRows = (
        migratedStore.db
          .prepare('SELECT rowid, CAST(message_seq AS INTEGER) AS message_seq FROM managed_messages_fts ORDER BY rowid ASC')
          .all() as Array<{ rowid: number; message_seq: number }>
      ).map((r) => ({ rowid: r.rowid, message_seq: r.message_seq }));
      assert.deepEqual(alignedRows, [
        { rowid: m1Seq, message_seq: m1Seq },
        { rowid: m2Seq, message_seq: m2Seq },
      ]);

      // Search, update, and delete all work on migrated rows
      assert.equal(migratedStore.searchMessageHistory({ query: '东京酒店', limit: 5 }).length, 1);
      migratedStore.updateMessage(m1Id, { text: 'updated after migration gamma' });
      assert.equal(migratedStore.searchMessageHistory({ query: 'gamma', limit: 5 }).length, 1);
      assert.equal(migratedStore.searchMessageHistory({ query: 'alpha', limit: 5 }).length, 0);

      // Insert an unindexed tail row directly into managed_messages to test incremental MAX(rowid) backfill
      migratedStore.db
        .prepare(
          `INSERT INTO managed_messages (id, session_id, role, text, is_sidecar, created_at)
           VALUES (?, ?, 'user', 'incremental tail delta', 0, ?)`,
        )
        .run('mmsg_tail_delta', s2Id, Date.now());
    } finally {
      migratedStore.close();
    }

    // Second open skips full rebuild (marker updated_at unchanged) and backfills only the new tail row
    const reopenedStore = new ManagedSessionStore({ dbPath });
    try {
      const markerAfter = reopenedStore.db
        .prepare("SELECT value, updated_at FROM managed_settings WHERE key = 'fts5_rowid_seq_version'")
        .get() as { value: string; updated_at: number } | undefined;
      assert.equal(markerAfter?.value, '1');
      assert.equal(markerAfter?.updated_at, markerUpdatedAt);

      const deltaHits = reopenedStore.searchMessageHistory({ query: 'incremental tail delta', limit: 5 });
      assert.equal(deltaHits.length, 1);
      assert.equal(deltaHits[0]!.messageId, 'mmsg_tail_delta');

      assert.equal(reopenedStore.deleteSession(s1Id), true);
      assert.equal(reopenedStore.searchMessageHistory({ query: 'gamma', limit: 5 }).length, 0);
      assert.equal(reopenedStore.searchMessageHistory({ query: 'beta', limit: 5 }).length, 1);
    } finally {
      reopenedStore.close();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('ManagedSessionStore FTS5 queries use indexed rowid lookups instead of unindexed full-table scans', () => {
  const store = new ManagedSessionStore();
  try {
    const hasFts = Boolean(
      store.db
        .prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'managed_messages_fts'")
        .get(),
    );
    if (!hasFts) return;

    const getPlanDetails = (sql: string): string[] =>
      (
        store.db.prepare(`EXPLAIN QUERY PLAN ${sql}`).all() as Array<{ detail?: string }>
      ).map((row) => row.detail ?? '');

    // 1. Startup backfill MAX(rowid)
    const backfillPlan = getPlanDetails(
      'SELECT COALESCE(MAX(rowid), 0) AS max_seq FROM managed_messages_fts',
    );
    assert.ok(backfillPlan.length > 0);
    assert.equal(
      backfillPlan.some((d) => /VIRTUAL TABLE INDEX 0:$/.test(d)),
      false,
      `Expected indexed MAX(rowid) lookup, got: ${JSON.stringify(backfillPlan)}`,
    );

    // 2. Message update delete by rowid
    const updateDeletePlan = getPlanDetails('DELETE FROM managed_messages_fts WHERE rowid = ?');
    assert.ok(
      updateDeletePlan.some((d) => d.includes('VIRTUAL TABLE INDEX 0:=')),
      `Expected rowid equality lookup, got: ${JSON.stringify(updateDeletePlan)}`,
    );
    assert.equal(
      updateDeletePlan.some((d) => /VIRTUAL TABLE INDEX 0:$/.test(d)),
      false,
    );

    // 3. Session delete by rowid IN (SELECT seq FROM managed_messages WHERE session_id = ?)
    const sessionDeletePlan = getPlanDetails(
      'DELETE FROM managed_messages_fts WHERE rowid IN (SELECT seq FROM managed_messages WHERE session_id = ?)',
    );
    assert.ok(
      sessionDeletePlan.some((d) => d.includes('VIRTUAL TABLE INDEX 0:=')),
      `Expected rowid equality lookup, got: ${JSON.stringify(sessionDeletePlan)}`,
    );
    assert.ok(
      sessionDeletePlan.some((d) => d.includes('idx_managed_messages_session_seq')),
      `Expected idx_managed_messages_session_seq covering index, got: ${JSON.stringify(sessionDeletePlan)}`,
    );
    assert.equal(
      sessionDeletePlan.some((d) => /VIRTUAL TABLE INDEX 0:$/.test(d)),
      false,
    );

    // 4. Search join on m.seq = f.rowid
    const searchPlan = getPlanDetails(
      `SELECT m.seq, m.id, m.session_id, s.title AS session_title, m.role, m.text, m.created_at
       FROM managed_messages_fts f
       JOIN managed_messages m ON m.seq = f.rowid
       LEFT JOIN managed_sessions s ON s.id = m.session_id
       WHERE managed_messages_fts MATCH ? AND m.is_sidecar = 0
       ORDER BY bm25(managed_messages_fts) ASC, m.seq DESC
       LIMIT ?`,
    );
    assert.ok(
      searchPlan.some((d) => d.includes('SEARCH m USING INTEGER PRIMARY KEY')),
      `Expected INTEGER PRIMARY KEY lookup on managed_messages, got: ${JSON.stringify(searchPlan)}`,
    );
  } finally {
    store.close();
  }
});
