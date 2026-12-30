import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import type { ManagedSessionEvent } from '@hi0/protocol';
import {
  DEFAULT_AGENT_BLUEPRINT_ID,
  ManagedSessionStore,
  SECRET_REDACTION_VERSION,
  SqliteDurableWorld,
  maskApiKey,
  openManagedSqliteDb,
  type ProviderOAuthSecretPair,
  type ProviderSecretStore,
} from '../src/index.ts';

function getLatestEventSeq(store: ManagedSessionStore, sessionId?: string): number {
  return store.listEventsAfter(0, sessionId, 5000).at(-1)?.seq ?? 0;
}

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
    for (const secret of [rawAnthropicKey, rawShortSecret, rawOAuthAccess, rawOAuthRefresh]) {
      assert.equal(publicCfgJson.includes(secret), false, `Public config leaked ${secret}`);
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

    store.appendMessage({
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

    store.appendMessage({
      sessionId: s1.id,
      role: 'assistant',
      text: 'Created chart.svg in /workspace!',
      thought: 'Checking files first',
      stopReason: 'end_turn',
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

    const seqBeforeDeltas = getLatestEventSeq(store);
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
    liveDeltaCoalesceWindowMs: 5_000,
    deltaCoalesceMaxBytes: 2048,
  });

  try {
    store.updateProviderConfig({ provider: 'anthropic', apiKey: rawSecret, setActive: true });
    const session = store.createSession({ title: 'Causal Coalescing' });
    const seqStart = getLatestEventSeq(store, session.id);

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
      [
        'turn.started',
        'thought.delta',
        'thought.delta',
        'text.delta',
        'tool.started',
        'text.delta',
        'turn.completed',
      ],
    );
    for (let i = 1; i < observed.length; i += 1) {
      assert.ok(observed[i - 1]!.seq < observed[i]!.seq, 'seq must be strictly monotonic');
    }
    // First delta on an idle session flushes immediately on the leading edge; subsequent deltas coalesce
    assert.equal(
      (observed[1] as Extract<ManagedSessionEvent, { type: 'thought.delta' }>).delta,
      'Plan: ',
    );
    assert.equal(
      (observed[2] as Extract<ManagedSessionEvent, { type: 'thought.delta' }>).delta,
      'check workspace.',
    );
    assert.equal(
      (observed[3] as Extract<ManagedSessionEvent, { type: 'text.delta' }>).delta,
      'Using key [REDACTED] now.',
    );
    assert.equal(
      (observed[5] as Extract<ManagedSessionEvent, { type: 'text.delta' }>).delta,
      'Done reading!',
    );

    const replayed = store.listEventsAfter(seqStart, session.id);
    assert.deepEqual(replayed, observed);

    // 2,000-token turn generates < 150 rows and replays completely within default LIMIT 500
    const seqBefore2k = getLatestEventSeq(store, session.id);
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
    const seqBeforeClose = getLatestEventSeq(store, session.id);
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

test('ManagedSessionStore flushes idle first deltas immediately, defers split-secret prefixes, and uses 16 ms live vs 40 ms background cadence', (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
  const dir = mkdtempSync(join(tmpdir(), 'hi0-session-leading-edge-'));
  const dbPath = join(dir, 'leading-edge.sqlite');
  const rawSecret = 'secretLeadingSplit_884422';

  const store = new ManagedSessionStore({ dbPath });

  try {
    store.updateProviderConfig({ provider: 'anthropic', apiKey: rawSecret, setActive: true });

    // 1. Immediate leading-edge delivery on an idle session with a live subscriber,
    //    followed by 16 ms trailing-edge cadence during the cooldown window
    const liveSession = store.createSession({ title: 'Live 16ms Cadence' });
    const liveObserved: ManagedSessionEvent[] = [];
    const unsubLive = store.subscribe((ev) => liveObserved.push(ev), { sessionId: liveSession.id });

    store.enqueueDeltaEvent({
      type: 'text.delta',
      sessionId: liveSession.id,
      turnId: 'turn_live',
      messageId: 'msg_live',
      delta: 'Hello ',
    });
    // Delivered synchronously on the leading edge (no timer tick needed)
    assert.equal(liveObserved.length, 1);
    assert.equal(liveObserved[0]?.type, 'text.delta');
    assert.equal((liveObserved[0] as Extract<ManagedSessionEvent, { type: 'text.delta' }>).delta, 'Hello ');

    // Subsequent chunks within the 16 ms live window coalesce instead of flushing immediately
    t.mock.timers.tick(4);
    store.enqueueDeltaEvent({
      type: 'text.delta',
      sessionId: liveSession.id,
      turnId: 'turn_live',
      messageId: 'msg_live',
      delta: 'world',
    });
    store.enqueueDeltaEvent({
      type: 'text.delta',
      sessionId: liveSession.id,
      turnId: 'turn_live',
      messageId: 'msg_live',
      delta: '!',
    });
    assert.equal(liveObserved.length, 1);

    t.mock.timers.tick(15);
    assert.equal(liveObserved.length, 1, 'should not flush before 16 ms live window elapses');

    t.mock.timers.tick(1);
    assert.equal(liveObserved.length, 2, 'should flush at 16 ms live window');
    assert.equal(
      (liveObserved[1] as Extract<ManagedSessionEvent, { type: 'text.delta' }>).delta,
      'world!',
    );

    // Once the 16 ms cooldown has elapsed and no bucket is pending, the next delta flushes immediately again
    t.mock.timers.tick(16);
    store.enqueueDeltaEvent({
      type: 'thought.delta',
      sessionId: liveSession.id,
      turnId: 'turn_live',
      messageId: 'msg_live',
      delta: 'Next step.',
    });
    assert.equal(liveObserved.length, 3);
    assert.equal(liveObserved[2]?.type, 'thought.delta');
    assert.equal(
      (liveObserved[2] as Extract<ManagedSessionEvent, { type: 'thought.delta' }>).delta,
      'Next step.',
    );

    for (let i = 1; i < liveObserved.length; i += 1) {
      assert.ok(liveObserved[i - 1]!.seq < liveObserved[i]!.seq, 'live seq must be strictly monotonic');
    }
    unsubLive();

    // 2. Background session (no live subscribers) keeps the 40 ms coalescing window
    const bgSession = store.createSession({ title: 'Background 40ms Coalescing' });
    const countPersistedDeltas = (sid: string): number => {
      const row = store.db
        .prepare(
          `SELECT COUNT(*) AS cnt FROM managed_events WHERE session_id = ? AND type = 'text.delta'`,
        )
        .get(sid) as { cnt: number };
      return row.cnt;
    };

    store.enqueueDeltaEvent({
      type: 'text.delta',
      sessionId: bgSession.id,
      turnId: 'turn_bg',
      messageId: 'msg_bg',
      delta: 'First ',
    });
    assert.equal(countPersistedDeltas(bgSession.id), 1, 'idle background session still flushes leading edge');

    t.mock.timers.tick(5);
    store.enqueueDeltaEvent({
      type: 'text.delta',
      sessionId: bgSession.id,
      turnId: 'turn_bg',
      messageId: 'msg_bg',
      delta: 'second ',
    });
    store.enqueueDeltaEvent({
      type: 'text.delta',
      sessionId: bgSession.id,
      turnId: 'turn_bg',
      messageId: 'msg_bg',
      delta: 'third',
    });

    // At 39 ms after buffering (well past the 16 ms live window), background bucket must still be buffered
    t.mock.timers.tick(39);
    assert.equal(countPersistedDeltas(bgSession.id), 1, 'background session should wait full 40 ms');

    t.mock.timers.tick(1);
    assert.equal(countPersistedDeltas(bgSession.id), 2, 'background session should flush at 40 ms');

    // Global 'event' subscriber also activates the 16 ms live window
    const globalObserved: ManagedSessionEvent[] = [];
    const unsubGlobal = store.subscribe((ev) => globalObserved.push(ev));
    t.mock.timers.tick(40);
    store.enqueueDeltaEvent({
      type: 'sidecar.delta',
      sessionId: bgSession.id,
      queryId: 'q_global',
      delta: 'Lead ',
    });
    assert.equal(globalObserved.length, 1);
    store.enqueueDeltaEvent({
      type: 'sidecar.delta',
      sessionId: bgSession.id,
      queryId: 'q_global',
      delta: 'tail',
    });
    t.mock.timers.tick(16);
    assert.equal(globalObserved.length, 2, 'global subscriber should trigger 16 ms live cadence');
    assert.equal(
      (globalObserved[1] as Extract<ManagedSessionEvent, { type: 'sidecar.delta' }>).delta,
      'tail',
    );
    unsubGlobal();

    // 3. Split-secret guard defers leading-edge flush when an idle delta ends with a partial secret prefix
    const secretSession = store.createSession({ title: 'Split Secret Leading Guard' });
    const secretObserved: ManagedSessionEvent[] = [];
    const unsubSecret = store.subscribe((ev) => secretObserved.push(ev), {
      sessionId: secretSession.id,
    });

    store.enqueueDeltaEvent({
      type: 'text.delta',
      sessionId: secretSession.id,
      turnId: 'turn_sec',
      messageId: 'msg_sec',
      delta: 'API key: secretLeading',
    });
    assert.equal(
      secretObserved.length,
      0,
      'partial secret prefix must not flush on the leading edge',
    );
    assert.equal(
      countPersistedDeltas(secretSession.id),
      0,
      'partial secret prefix must not persist to SQLite before coalescing',
    );

    t.mock.timers.tick(5);
    store.enqueueDeltaEvent({
      type: 'text.delta',
      sessionId: secretSession.id,
      turnId: 'turn_sec',
      messageId: 'msg_sec',
      delta: 'Split_884422 done.',
    });
    t.mock.timers.tick(11);
    assert.equal(secretObserved.length, 1);
    assert.equal(
      (secretObserved[0] as Extract<ManagedSessionEvent, { type: 'text.delta' }>).delta,
      'API key: [REDACTED] done.',
    );

    // 1-character partial secret prefix on an idle session is also deferred and redacted
    t.mock.timers.tick(20);
    store.enqueueDeltaEvent({
      type: 'text.delta',
      sessionId: secretSession.id,
      turnId: 'turn_sec2',
      messageId: 'msg_sec2',
      delta: 'val=s',
    });
    assert.equal(secretObserved.length, 1, '1-char secret prefix must defer leading-edge flush');
    store.enqueueDeltaEvent({
      type: 'text.delta',
      sessionId: secretSession.id,
      turnId: 'turn_sec2',
      messageId: 'msg_sec2',
      delta: `${rawSecret.slice(1)} ok`,
    });
    t.mock.timers.tick(16);
    assert.equal(secretObserved.length, 2);
    assert.equal(
      (secretObserved[1] as Extract<ManagedSessionEvent, { type: 'text.delta' }>).delta,
      'val=[REDACTED] ok',
    );

    // A full secret in a single idle delta is safe to flush immediately because sanitizeEventPayload redacts it
    t.mock.timers.tick(20);
    store.enqueueDeltaEvent({
      type: 'text.delta',
      sessionId: secretSession.id,
      turnId: 'turn_sec3',
      messageId: 'msg_sec3',
      delta: `full=${rawSecret}!`,
    });
    assert.equal(secretObserved.length, 3);
    assert.equal(
      (secretObserved[2] as Extract<ManagedSessionEvent, { type: 'text.delta' }>).delta,
      'full=[REDACTED]!',
    );

    // Ad-hoc unconfigured well-known token prefix (e.g. sk-ant-...) split across leading edge is also deferred and redacted
    t.mock.timers.tick(20);
    store.enqueueDeltaEvent({
      type: 'text.delta',
      sessionId: secretSession.id,
      turnId: 'turn_sec4',
      messageId: 'msg_sec4',
      delta: 'adhoc=sk-ant-unconfig',
    });
    assert.equal(secretObserved.length, 3, 'unconfigured sk-ant- prefix must defer leading-edge flush');
    store.enqueueDeltaEvent({
      type: 'text.delta',
      sessionId: secretSession.id,
      turnId: 'turn_sec4',
      messageId: 'msg_sec4',
      delta: 'uredSecretToken99887766!',
    });
    t.mock.timers.tick(16);
    assert.equal(secretObserved.length, 4);
    assert.equal(
      (secretObserved[3] as Extract<ManagedSessionEvent, { type: 'text.delta' }>).delta,
      'adhoc=[REDACTED]!',
    );

    // turn.completed resets per-session cooldown so an immediate next-turn delta flushes synchronously
    store.appendEvent({
      type: 'turn.completed',
      sessionId: secretSession.id,
      turnId: 'turn_sec4',
      message: {
        id: 'msg_done',
        sessionId: secretSession.id,
        role: 'assistant',
        text: 'Done',
        createdAt: Date.now(),
      },
    });
    t.mock.timers.tick(1);
    store.enqueueDeltaEvent({
      type: 'text.delta',
      sessionId: secretSession.id,
      turnId: 'turn_sec5',
      messageId: 'msg_sec5',
      delta: 'Immediate follow-up ',
    });
    assert.equal(secretObserved.at(-1)?.type, 'text.delta');
    assert.equal(
      (secretObserved.at(-1) as Extract<ManagedSessionEvent, { type: 'text.delta' }>).delta,
      'Immediate follow-up ',
    );
    unsubSecret();

    // 4. Fresh idle session with a live subscriber stays well under 150 SQLite rows for a 2,000-token burst
    const burstSession = store.createSession({ title: '2k Burst Leading Edge' });
    const burstSeqStart = getLatestEventSeq(store, burstSession.id);
    const burstObserved: ManagedSessionEvent[] = [];
    const unsubBurst = store.subscribe((ev) => burstObserved.push(ev), {
      sessionId: burstSession.id,
    });

    let expectedBurst = '';
    for (let i = 0; i < 2000; i += 1) {
      const piece = `tok${i % 50} `;
      expectedBurst += piece;
      store.enqueueDeltaEvent({
        type: 'text.delta',
        sessionId: burstSession.id,
        turnId: 'turn_burst',
        messageId: 'msg_burst',
        delta: piece,
      });
    }
    const burstReplayed = store.listEventsAfter(burstSeqStart, burstSession.id);
    unsubBurst();

    assert.ok(
      burstReplayed.length < 150,
      `Expected < 150 rows for 2000-token burst, got ${burstReplayed.length}`,
    );
    assert.deepEqual(burstReplayed, burstObserved);
    for (let i = 1; i < burstReplayed.length; i += 1) {
      assert.ok(burstReplayed[i - 1]!.seq < burstReplayed[i]!.seq, 'burst seq must be strictly monotonic');
    }
    const joinedBurst = burstReplayed
      .filter((e): e is Extract<ManagedSessionEvent, { type: 'text.delta' }> => e.type === 'text.delta')
      .map((e) => e.delta)
      .join('');
    assert.equal(joinedBurst, expectedBurst);

    // 5. Deleting a session clears its pending deltas and cooldown state cleanly
    store.deleteSession(liveSession.id);
    store.deleteSession(bgSession.id);
    store.deleteSession(secretSession.id);
    store.deleteSession(burstSession.id);
  } finally {
    store.close();
    t.mock.timers.reset();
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

test('ManagedSessionStore migrates legacy SQLite DBs without data loss and persists cumulative usage, cost estimates, and budget caps across restart', () => {
  const dir = mkdtempSync(join(tmpdir(), 'hi0-session-store-usage-mig-'));
  const dbPath = join(dir, 'legacy-managed.sqlite');

  try {
    // 1. Seed a legacy DB missing usage/cost/step/budget columns on managed_sessions and managed_messages
    const legacyDb = openManagedSqliteDb(dbPath);
    legacyDb.exec(`
      CREATE TABLE managed_sessions (
        id TEXT PRIMARY KEY,
        agent_id TEXT NOT NULL,
        title TEXT NOT NULL,
        status TEXT NOT NULL,
        provider TEXT NOT NULL,
        model TEXT NOT NULL,
        last_message_preview TEXT,
        pending_question_json TEXT,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      );
      CREATE TABLE managed_messages (
        seq INTEGER PRIMARY KEY AUTOINCREMENT,
        id TEXT NOT NULL UNIQUE,
        session_id TEXT NOT NULL,
        role TEXT NOT NULL,
        text TEXT NOT NULL,
        thought TEXT,
        mode TEXT,
        is_sidecar INTEGER NOT NULL DEFAULT 0,
        query_id TEXT,
        tool_traces_json TEXT,
        stop_reason TEXT,
        created_at INTEGER NOT NULL
      );
      INSERT INTO managed_sessions (id, agent_id, title, status, provider, model, created_at, updated_at)
      VALUES ('wrun_legacy_001', 'default-operator', 'Legacy Session', 'completed', 'anthropic', 'claude-sonnet-5-5', 1000, 1500);
      INSERT INTO managed_messages (id, session_id, role, text, mode, created_at)
      VALUES ('mmsg_legacy_001', 'wrun_legacy_001', 'user', 'Preserved legacy prompt', 'prompt', 1000);
    `);
    legacyDb.close();

    // 2. Open with ManagedSessionStore -> automatic PRAGMA table_info migration must preserve legacy rows
    const store1 = new ManagedSessionStore({ dbPath });
    try {
      const legacyDetail = store1.getSessionDetail('wrun_legacy_001');
      assert.ok(legacyDetail);
      assert.equal(legacyDetail.title, 'Legacy Session');
      assert.equal(legacyDetail.messages.length, 1);
      assert.equal(legacyDetail.messages[0]?.text, 'Preserved legacy prompt');
      assert.equal(legacyDetail.usage, undefined);
      assert.equal(legacyDetail.estimatedCostUsd, undefined);
      assert.equal(legacyDetail.stepCount, undefined);
      assert.equal(legacyDetail.budget, undefined);

      // 3. Create new session with initial budget caps and record 2 turns of usage
      const session = store1.createSession({
        title: 'Budgeted Session',
        provider: 'anthropic',
        model: 'claude-sonnet-5-5',
        budget: { maxSteps: 10, maxSpendUsd: 0.5 },
      });
      assert.deepEqual(session.budget, { maxSteps: 10, maxSpendUsd: 0.5 });

      const msg1 = store1.appendMessage({
        sessionId: session.id,
        role: 'assistant',
        text: 'Turn 1 done',
        usage: { inputTokens: 10_000, outputTokens: 2_000, cacheReadTokens: 5_000 },
        estimatedCostUsd: 0.0615,
      });
      assert.deepEqual(msg1.usage, { inputTokens: 10_000, outputTokens: 2_000, cacheReadTokens: 5_000 });
      assert.equal(msg1.estimatedCostUsd, 0.0615);

      const afterTurn1 = store1.recordSessionUsage(session.id, {
        usage: { inputTokens: 10_000, outputTokens: 2_000, cacheReadTokens: 5_000 },
        estimatedCostUsd: 0.0615,
        stepsDelta: 3,
      });
      assert.ok(afterTurn1);
      assert.deepEqual(afterTurn1.usage, {
        inputTokens: 10_000,
        outputTokens: 2_000,
        cacheReadTokens: 5_000,
      });
      assert.equal(afterTurn1.estimatedCostUsd, 0.0615);
      assert.equal(afterTurn1.stepCount, 3);

      // Turn 2 adds partial usage + reasoning tokens
      const afterTurn2 = store1.recordSessionUsage(session.id, {
        usage: { inputTokens: 4_000, outputTokens: 1_000, reasoningTokens: 500 },
        estimatedCostUsd: 0.0345,
        stepsDelta: 2,
      });
      assert.ok(afterTurn2);
      assert.deepEqual(afterTurn2.usage, {
        inputTokens: 14_000,
        outputTokens: 3_000,
        cacheReadTokens: 5_000,
        reasoningTokens: 500,
      });
      assert.equal(afterTurn2.estimatedCostUsd, 0.096);
      assert.equal(afterTurn2.stepCount, 5);

      // Update budget caps (raise steps, clear spend cap)
      const afterBudget = store1.updateSessionBudget(session.id, {
        maxSteps: 20,
        maxSpendUsd: null,
      });
      assert.ok(afterBudget);
      assert.deepEqual(afterBudget.budget, { maxSteps: 20 });

      // Unpriced session records tokens & steps while leaving estimatedCostUsd undefined
      const unpricedSession = store1.createSession({
        title: 'Custom Relay Session',
        provider: 'custom:relay',
        model: 'custom-model',
      });
      const unpricedAfter = store1.recordSessionUsage(unpricedSession.id, {
        usage: { inputTokens: 5_000, outputTokens: 1_000 },
        estimatedCostUsd: null,
        stepsDelta: 1,
      });
      assert.ok(unpricedAfter);
      assert.deepEqual(unpricedAfter.usage, { inputTokens: 5_000, outputTokens: 1_000 });
      assert.equal(unpricedAfter.estimatedCostUsd, undefined);
      assert.equal(unpricedAfter.stepCount, 1);

      // Verify persistence across full DB close + reopen
      store1.close();
      const store2 = new ManagedSessionStore({ dbPath });
      try {
        const reopened = store2.getSessionDetail(session.id);
        assert.ok(reopened);
        assert.deepEqual(reopened.usage, {
          inputTokens: 14_000,
          outputTokens: 3_000,
          cacheReadTokens: 5_000,
          reasoningTokens: 500,
        });
        assert.equal(reopened.estimatedCostUsd, 0.096);
        assert.equal(reopened.stepCount, 5);
        assert.deepEqual(reopened.budget, { maxSteps: 20 });
        assert.equal(reopened.messages[0]?.estimatedCostUsd, 0.0615);
        assert.deepEqual(reopened.messages[0]?.usage, {
          inputTokens: 10_000,
          outputTokens: 2_000,
          cacheReadTokens: 5_000,
        });
      } finally {
        store2.close();
      }
    } finally {
      store1.close();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('ManagedSessionStore persists priority queue (URGENT > HIGH > MEDIUM > LOW + FIFO) and schedules across restarts', () => {
  const rootDir = mkdtempSync(join(tmpdir(), 'hi0-queue-store-'));
  const dbPath = join(rootDir, 'managed-agent.sqlite');

  try {
    const store1 = new ManagedSessionStore({ dbPath });
    try {
      // Enqueue mixed priorities + same-priority FIFO tie-break + future scheduled task + paused task
      const low = store1.enqueueTask({
        title: 'Low task',
        prompt: 'low prompt',
        priority: 'LOW',
        queuedAt: 1_000,
      });
      const med1 = store1.enqueueTask({
        title: 'Medium 1',
        prompt: 'med1 prompt',
        priority: 'MEDIUM',
        queuedAt: 1_010,
      });
      const med2 = store1.enqueueTask({
        title: 'Medium 2',
        prompt: 'med2 prompt',
        priority: 'MEDIUM',
        queuedAt: 1_020,
      });
      const high = store1.enqueueTask({
        title: 'High task',
        prompt: 'high prompt',
        priority: 'HIGH',
        queuedAt: 1_030,
      });
      const urgent = store1.enqueueTask({
        title: 'Urgent task',
        prompt: 'urgent prompt',
        priority: 'URGENT',
        queuedAt: 1_040,
      });
      const future = store1.enqueueTask({
        title: 'Future urgent',
        prompt: 'future prompt',
        priority: 'URGENT',
        queuedAt: 1_050,
        scheduledFor: 50_000,
      });
      const paused = store1.enqueueTask({
        title: 'Paused urgent',
        prompt: 'paused prompt',
        priority: 'URGENT',
        queuedAt: 1_060,
        status: 'paused',
      });

      // Verify claim order at t=2_000: URGENT -> HIGH -> MEDIUM(1) -> MEDIUM(2) -> LOW
      // Future and paused must NOT be claimed at t=2_000.
      const claim1 = store1.claimNextReadyTask(2_000);
      assert.equal(claim1?.id, urgent.id);
      assert.equal(claim1?.status, 'running');

      const claim2 = store1.claimNextReadyTask(2_000);
      assert.equal(claim2?.id, high.id);

      const claim3 = store1.claimNextReadyTask(2_000);
      assert.equal(claim3?.id, med1.id);

      // Reprioritize LOW up to URGENT before claiming next
      store1.updateQueuedTask(low.id, { priority: 'URGENT' });
      const claim4 = store1.claimNextReadyTask(2_000);
      assert.equal(claim4?.id, low.id);

      const claim5 = store1.claimNextReadyTask(2_000);
      assert.equal(claim5?.id, med2.id);

      // Nothing else ready at t=2_000
      assert.equal(store1.claimNextReadyTask(2_000), null);

      // Future task becomes claimable at t=50_000
      const peekFuture = store1.peekNextReadyTask(50_000);
      assert.equal(peekFuture?.id, future.id);

      // Create an active schedule & a paused schedule
      const cronSched = store1.createSchedule({
        title: 'Weekday standup',
        prompt: 'Prepare standup summary',
        priority: 'HIGH',
        scheduleType: 'cron',
        cronExpression: '0 8 * * 1-5',
        timezone: 'UTC',
        nextRunAt: 3_000,
      });
      const pausedSched = store1.createSchedule({
        title: 'Paused one-shot',
        prompt: 'Run later',
        priority: 'LOW',
        scheduleType: 'once',
        scheduledFor: 4_000,
        nextRunAt: 4_000,
        status: 'paused',
      });

      assert.equal(store1.listDueSchedules(3_500).length, 1);
      assert.equal(store1.listDueSchedules(3_500)[0]?.id, cronSched.id);

      // Create a running session to verify recoverInterruptedSessions resets it while keeping queue/schedules
      const runningSess = store1.createSession({ title: 'Interrupted run' });
      store1.updateSession(runningSess.id, { status: 'running' });

      // Leave `urgent` in `running` state, `future` in `queued`, `paused` in `paused`
      assert.equal(paused.status, 'paused');
      assert.equal(pausedSched.status, 'paused');
    } finally {
      store1.close();
    }

    // Reopen SQLite DB (simulating hub restart — constructor runs recoverInterruptedSessions automatically)
    const store2 = new ManagedSessionStore({ dbPath });
    try {
      const sessions = store2.listSessions();
      assert.equal(sessions[0]?.status, 'idle');

      const tasks = store2.listQueuedTasks();
      const byTitle = new Map(tasks.map((t) => [t.title, t]));
      // Interrupted running tasks are marked failed, while queued and paused tasks survive intact
      assert.equal(byTitle.get('Urgent task')?.status, 'failed');
      assert.equal(byTitle.get('Future urgent')?.status, 'queued');
      assert.equal(byTitle.get('Paused urgent')?.status, 'paused');

      // Schedules survive restart intact
      const schedules = store2.listSchedules();
      assert.equal(schedules.length, 2);
      assert.equal(schedules.find((s) => s.title === 'Weekday standup')?.status, 'active');
      assert.equal(schedules.find((s) => s.title === 'Paused one-shot')?.status, 'paused');
    } finally {
      store2.close();
    }
  } finally {
    rmSync(rootDir, { recursive: true, force: true });
  }
});

test('ManagedSessionStore forward-migrates an older SQLite DB missing queue and schedule tables', () => {
  const rootDir = mkdtempSync(join(tmpdir(), 'hi0-queue-migrate-'));
  const dbPath = join(rootDir, 'legacy.sqlite');

  try {
    // Seed a legacy DB with only schema_meta and managed_sessions (no managed_task_queue / managed_task_schedules)
    const rawDb = openManagedSqliteDb(dbPath);
    try {
      rawDb.exec(`
        CREATE TABLE schema_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
        INSERT INTO schema_meta (key, value) VALUES ('version', '1');
        CREATE TABLE managed_sessions (
          id TEXT PRIMARY KEY,
          agent_id TEXT NOT NULL,
          title TEXT NOT NULL,
          status TEXT NOT NULL,
          provider TEXT NOT NULL DEFAULT 'anthropic',
          model TEXT NOT NULL DEFAULT 'claude-sonnet-4-5',
          last_message_preview TEXT,
          pending_question_json TEXT,
          created_at INTEGER NOT NULL,
          updated_at INTEGER NOT NULL
        );
        INSERT INTO managed_sessions (id, agent_id, title, status, provider, model, created_at, updated_at)
        VALUES ('wrun_00000000000000000000000000000001', 'default-operator', 'Legacy Session', 'idle', 'anthropic', 'claude-sonnet-4-5', 1000, 1000);
      `);
    } finally {
      rawDb.close();
    }

    const store = new ManagedSessionStore({ dbPath });
    try {
      const existing = store.listSessions();
      assert.equal(existing.length, 1);
      assert.equal(existing[0]?.title, 'Legacy Session');

      const task = store.enqueueTask({
        title: 'Post-migration task',
        prompt: 'Verify migrated queue',
        priority: 'HIGH',
      });
      assert.equal(task.priority, 'HIGH');
      assert.equal(store.listQueuedTasks().length, 1);

      const sched = store.createSchedule({
        title: 'Post-migration schedule',
        prompt: 'Verify migrated schedule',
        scheduleType: 'cron',
        cronExpression: '0 9 * * *',
        timezone: 'UTC',
        nextRunAt: Date.now() + 60_000,
      });
      assert.equal(sched.scheduleType, 'cron');
      assert.equal(store.listSchedules().length, 1);

      // Deleting a session with pending queued tasks and active schedules must cancel/remove them
      // instead of leaving orphaned NULL-session tasks that resurrect into ghost sessions.
      const doomed = store.createSession({ title: 'Doomed Session' });
      const doomedTask = store.enqueueTask({
        sessionId: doomed.id,
        title: 'Doomed queued task',
        prompt: 'Should be deleted with session',
      });
      const doomedSched = store.createSchedule({
        sessionId: doomed.id,
        title: 'Doomed schedule',
        prompt: 'Should be cancelled with session',
        scheduleType: 'cron',
        cronExpression: '0 10 * * *',
        timezone: 'UTC',
      });
      assert.equal(store.deleteSession(doomed.id), true);
      assert.equal(store.getQueuedTask(doomedTask.id), null);
      assert.equal(store.getSchedule(doomedSched.id)?.status, 'cancelled');
    } finally {
      store.close();
    }
  } finally {
    rmSync(rootDir, { recursive: true, force: true });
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

test('ManagedSessionStore.getPublicConfig reuses activeProvider summary without re-querying secretStore', () => {
  const apiKeys = new Map<string, string>();
  const oauthPairs = new Map<string, { accessToken: string; refreshToken?: string }>();
  const getCounts = new Map<string, number>();
  const getOAuthCounts = new Map<string, number>();

  const countingSecretStore: ProviderSecretStore = {
    isPersistent: true,
    handles: () => true,
    get: (pid) => {
      getCounts.set(pid, (getCounts.get(pid) ?? 0) + 1);
      return apiKeys.get(pid) ?? null;
    },
    set: (pid, secret) => {
      apiKeys.set(pid, secret);
    },
    delete: (pid) => {
      apiKeys.delete(pid);
    },
    getOAuth: (pid) => {
      getOAuthCounts.set(pid, (getOAuthCounts.get(pid) ?? 0) + 1);
      return oauthPairs.get(pid) ?? null;
    },
    setOAuth: (pid, tokens) => {
      oauthPairs.set(pid, tokens);
    },
    deleteOAuth: (pid) => {
      oauthPairs.delete(pid);
    },
  };

  const store = new ManagedSessionStore({ secretStore: countingSecretStore });
  try {
    // 1. Active provider 'gemini' must resolve API key and OAuth only once (not re-resolved for activeProvider)
    store.updateProviderConfig({ activeProvider: 'gemini' });
    getCounts.clear();
    getOAuthCounts.clear();
    const geminiCfg = store.getPublicConfig();
    assert.equal(geminiCfg.activeProvider, 'gemini');
    assert.equal(geminiCfg.hasApiKey, false);
    assert.equal(getCounts.get('gemini'), 1, 'active gemini API key must not be queried twice');
    assert.equal(getOAuthCounts.get('gemini'), 1, 'active gemini OAuth must not be queried twice');

    // 2. Configured activeProvider ('openai') with DB row must reuse its summary without re-querying
    store.updateProviderConfig({ provider: 'openai', apiKey: 'sk-openai-reuse-0001', setActive: true });
    store.updateProviderConfig({ provider: 'anthropic', apiKey: 'sk-ant-reuse-0002', setActive: false });
    store.setOAuthCredentials('codex', {
      accessToken: 'codex-access-reuse-0003',
      accountLabel: 'reuse@example.com',
      setActive: false,
    });

    getCounts.clear();
    getOAuthCounts.clear();

    const cfg = store.getPublicConfig();
    assert.equal(cfg.activeProvider, 'openai');
    assert.equal(cfg.hasApiKey, true);
    assert.equal(cfg.oauthConnected, false);
    assert.equal(getCounts.get('openai'), 1, 'activeProvider API key must be resolved only once');
    assert.equal(getOAuthCounts.get('openai'), 1, 'activeProvider OAuth must be resolved only once');
    assert.equal(getCounts.get('anthropic'), 1);
    assert.equal(getCounts.get('codex'), 1);
    assert.equal(getCounts.get('gemini'), 1, 'gemini fallback should be checked once when not in DB rows');
  } finally {
    store.close();
  }
});

test('ManagedSessionStore.setOAuthCredentials rejects stale refresh writes but accepts unconditional sign-in writes', () => {
  const store = new ManagedSessionStore();
  try {
    const now = Date.now();
    const newerExpiresAt = now + 3_600_000;
    const olderExpiresAt = now + 600_000;
    const evenNewerExpiresAt = now + 7_200_000;

    // 1. Initial sign-in stores newer token
    store.setOAuthCredentials('codex', {
      accessToken: 'at_newer_token',
      refreshToken: 'rt_newer_token',
      accountLabel: 'acct_codex_1',
      expiresAt: newerExpiresAt,
      source: 'sign_in',
    });

    // 2. Out-of-order refresh write with older expiresAt must be rejected
    store.setOAuthCredentials('codex', {
      accessToken: 'at_stale_refresh',
      refreshToken: 'rt_stale_refresh',
      accountLabel: 'acct_codex_1',
      expiresAt: olderExpiresAt,
      setActive: false,
      source: 'refresh',
    });

    const afterStaleRefresh = store.getProviderCredentials('codex');
    assert.equal(afterStaleRefresh.oauth?.accessToken, 'at_newer_token');
    assert.equal(afterStaleRefresh.oauth?.refreshToken, 'rt_newer_token');
    assert.equal(afterStaleRefresh.oauth?.expiresAt, newerExpiresAt);

    // 3. Refresh write with newer expiresAt must succeed
    store.setOAuthCredentials('codex', {
      accessToken: 'at_rotated_newer',
      refreshToken: 'rt_rotated_newer',
      accountLabel: 'acct_codex_1',
      expiresAt: evenNewerExpiresAt,
      setActive: false,
      source: 'refresh',
    });

    const afterNewerRefresh = store.getProviderCredentials('codex');
    assert.equal(afterNewerRefresh.oauth?.accessToken, 'at_rotated_newer');
    assert.equal(afterNewerRefresh.oauth?.refreshToken, 'rt_rotated_newer');
    assert.equal(afterNewerRefresh.oauth?.expiresAt, evenNewerExpiresAt);

    // 4. Explicit sign-in write must unconditionally replace credentials even with an older expiresAt
    store.setOAuthCredentials('codex', {
      accessToken: 'at_resigned_in',
      refreshToken: 'rt_resigned_in',
      accountLabel: 'acct_codex_2',
      expiresAt: olderExpiresAt,
      source: 'sign_in',
    });

    const afterSignIn = store.getProviderCredentials('codex');
    assert.equal(afterSignIn.oauth?.accessToken, 'at_resigned_in');
    assert.equal(afterSignIn.oauth?.refreshToken, 'rt_resigned_in');
    assert.equal(afterSignIn.oauth?.accountLabel, 'acct_codex_2');
    assert.equal(afterSignIn.oauth?.expiresAt, olderExpiresAt);

    // 5. Late refresh write after clearOAuthCredentials must not resurrect logged-out credentials
    store.clearOAuthCredentials('codex');
    store.setOAuthCredentials('codex', {
      accessToken: 'at_late_post_logout_refresh',
      refreshToken: 'rt_late_post_logout_refresh',
      accountLabel: 'acct_codex_2',
      expiresAt: evenNewerExpiresAt,
      setActive: false,
      source: 'refresh',
    });
    assert.equal(store.getProviderCredentials('codex').oauth, undefined);
  } finally {
    store.close();
  }
});

test('ManagedSessionStore.listRecentMessages matches listMessages().slice(-6) with secret redaction and uses idx_managed_messages_session_seq without temp B-tree', () => {
  const store = new ManagedSessionStore();
  try {
    const rawAnthropicKey = 'sk-ant-recent-tail-fixture-secret-9876543210';
    const rawOAuthAccess = 'oauth_access_recent_tail_fixture_xyz123456';
    store.updateProviderConfig({
      activeProvider: 'anthropic',
      model: 'claude-sonnet-5-5',
      apiKey: rawAnthropicKey,
    });
    store.setOAuthCredentials('codex', {
      accessToken: rawOAuthAccess,
      refreshToken: 'oauth_refresh_recent_tail_fixture_abc987654',
      accountLabel: 'tail@example.invalid',
      expiresAt: Date.now() + 3600_000,
      setActive: false,
    });

    const session = store.createSession({ title: 'Tail Query Parity Session' });
    const otherSession = store.createSession({ title: 'Isolated Other Session' });
    store.appendMessage({
      sessionId: otherSession.id,
      role: 'user',
      text: 'message in another session must not bleed into tail query',
    });

    // 0 messages
    assert.deepEqual(store.listRecentMessages(session.id, 6), store.listMessages(session.id).slice(-6));
    assert.deepEqual(store.listRecentMessages(session.id, 6), []);

    // Non-positive, sub-1 fractional, and non-finite limits return [] without scanning
    assert.deepEqual(store.listRecentMessages(session.id, 0), []);
    assert.deepEqual(store.listRecentMessages(session.id, 0.5), []);
    assert.deepEqual(store.listRecentMessages(session.id, -5), []);
    assert.deepEqual(store.listRecentMessages(session.id, Number.NaN), []);

    const appendIndexedMessage = (idx: number) => {
      const isAssistant = idx % 2 === 1;
      store.appendMessage({
        sessionId: session.id,
        role: isAssistant ? 'assistant' : 'user',
        text: `Turn ${idx} payload key=${rawAnthropicKey} token=${rawOAuthAccess}`,
        ...(isAssistant ? { thought: `Thinking about ${rawAnthropicKey} step ${idx}` } : {}),
        mode: isAssistant ? undefined : 'prompt',
        ...(isAssistant
          ? {
              usage: {
                inputTokens: 100 + idx,
                outputTokens: 50 + idx,
                cacheReadTokens: 10,
                cacheWriteTokens: 5,
                reasoningTokens: 20,
              },
              estimatedCostUsd: 0.0025 + idx * 0.0001,
              toolTraces: [
                {
                  callId: `tc_${idx}`,
                  toolName: 'shell',
                  status: 'completed',
                  startedAt: 1000 + idx,
                  endedAt: 1010 + idx,
                  inputPreview: `echo ${rawAnthropicKey}`,
                  outputPreview: `Bearer ${rawOAuthAccess}`,
                },
              ],
            }
          : {}),
      });
    };

    // 3 messages (< limit)
    for (let i = 0; i < 3; i += 1) {
      appendIndexedMessage(i);
    }
    const recent3 = store.listRecentMessages(session.id, 6);
    assert.equal(recent3.length, 3);
    assert.deepEqual(recent3, store.listMessages(session.id).slice(-6));

    // 6 messages (== limit)
    for (let i = 3; i < 6; i += 1) {
      appendIndexedMessage(i);
    }
    const recent6 = store.listRecentMessages(session.id, 6);
    assert.equal(recent6.length, 6);
    assert.deepEqual(recent6, store.listMessages(session.id).slice(-6));

    // 500 messages (> limit)
    for (let i = 6; i < 500; i += 1) {
      appendIndexedMessage(i);
    }
    const recent500 = store.listRecentMessages(session.id, 6);
    const fullTail500 = store.listMessages(session.id).slice(-6);
    assert.equal(recent500.length, 6);
    assert.deepEqual(recent500, fullTail500);

    // Verify chronological ascending order and secret redaction parity
    for (let i = 0; i < recent500.length; i += 1) {
      const expectedIdx = 494 + i;
      assert.ok(
        recent500[i]!.text.startsWith(`Turn ${expectedIdx} `),
        `Expected ascending turn ${expectedIdx}, got ${recent500[i]!.text}`,
      );
      const serialized = JSON.stringify(recent500[i]);
      assert.equal(serialized.includes(rawAnthropicKey), false);
      assert.equal(serialized.includes(rawOAuthAccess), false);
      assert.ok(serialized.includes('[REDACTED]'));
    }

    // Verify EXPLAIN QUERY PLAN uses idx_managed_messages_session_seq with no temporary B-tree sort
    const planRows = store.db
      .prepare(
        `EXPLAIN QUERY PLAN
         SELECT seq, id, session_id, role, text, thought, mode, is_sidecar, query_id, tool_traces_json, usage_json, estimated_cost_usd, stop_reason, created_at
         FROM managed_messages
         WHERE session_id = ?
         ORDER BY seq DESC
         LIMIT ?`,
      )
      .all(session.id, 6) as Array<{ detail?: string }>;
    const planText = planRows.map((row) => String(row.detail ?? '')).join('\n');
    assert.match(
      planText,
      /USING INDEX idx_managed_messages_session_seq/i,
      `Expected idx_managed_messages_session_seq in query plan, got: ${planText}`,
    );
    assert.doesNotMatch(
      planText,
      /USE TEMP B-TREE/i,
      `Expected no temporary B-tree sort in query plan, got: ${planText}`,
    );
  } finally {
    store.close();
  }
});

test('ManagedSessionStore.promoteSchedule atomically commits task + schedule metadata and rolls back both on write failure', () => {
  const dir = mkdtempSync(join(tmpdir(), 'hi0-session-store-promote-'));
  const dbPath = join(dir, 'managed-agent.sqlite');
  const store = new ManagedSessionStore({ dbPath });
  try {
    const now = Date.UTC(2026, 2, 1, 10, 0, 0);
    const nextRun = now + 3_600_000;

    // Missing schedule -> returns null without inserting any task
    const missing = store.promoteSchedule('sched_nonexistent', {
      task: { prompt: 'Should not insert', priority: 'HIGH', queuedAt: now },
      dispatch: { dispatchedAt: now, nextRunAt: null, status: 'completed', incrementRunCount: true },
    });
    assert.equal(missing, null);
    assert.equal(store.listQueuedTasks().length, 0);

    // Create recurring cron schedule
    const sched = store.createSchedule({
      title: 'Atomic Hourly',
      prompt: 'Run hourly audit',
      priority: 'HIGH',
      scheduleType: 'cron',
      cronExpression: '0 * * * *',
      timezone: 'UTC',
      nextRunAt: now - 1_000,
    });

    // Inject a SQLite write failure on managed_task_schedules UPDATE
    store.db.exec(`
      CREATE TRIGGER fail_schedule_update
      BEFORE UPDATE ON managed_task_schedules
      BEGIN
        SELECT RAISE(ABORT, 'injected schedule update failure');
      END;
    `);

    const observedEvents: ManagedSessionEvent[] = [];
    const unsubscribe = store.subscribe((ev) => observedEvents.push(ev));
    try {
      assert.throws(
        () =>
          store.promoteSchedule(sched.id, {
            task: {
              title: sched.title,
              prompt: sched.prompt,
              priority: sched.priority,
              scheduledFor: sched.nextRunAt,
              queuedAt: now,
            },
            dispatch: {
              dispatchedAt: now,
              nextRunAt: nextRun,
              status: 'active',
              incrementRunCount: true,
            },
          }),
        /injected schedule update failure/,
      );

      // Verify full rollback: zero orphaned queued tasks, unchanged schedule row, zero phantom events
      assert.equal(store.listQueuedTasks().length, 0);
      const afterFail = store.getSchedule(sched.id);
      assert.ok(afterFail);
      assert.equal(afterFail.runCount, 0);
      assert.equal(afterFail.nextRunAt, now - 1_000);
      assert.equal(afterFail.lastQueuedTaskId, null);
      assert.equal(observedEvents.length, 0);

      // Remove failing trigger and verify atomic commit succeeds cleanly
      store.db.exec('DROP TRIGGER fail_schedule_update;');
      const promoted = store.promoteSchedule(sched.id, {
        task: {
          title: sched.title,
          prompt: sched.prompt,
          priority: sched.priority,
          scheduledFor: sched.nextRunAt,
          queuedAt: now,
        },
        dispatch: {
          dispatchedAt: now,
          nextRunAt: nextRun,
          status: 'active',
          incrementRunCount: true,
        },
      });
      assert.ok(promoted);
      assert.equal(promoted.task.scheduleId, sched.id);
      assert.equal(promoted.schedule.runCount, 1);
      assert.equal(promoted.schedule.nextRunAt, nextRun);
      assert.equal(promoted.schedule.lastQueuedTaskId, promoted.task.id);
      assert.equal(store.listQueuedTasks().length, 1);
      assert.equal(observedEvents.filter((e) => e.type === 'queue.updated').length, 1);
      assert.equal(observedEvents.filter((e) => e.type === 'schedule.updated').length, 1);
    } finally {
      unsubscribe();
    }
  } finally {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('ManagedSessionStore binds FTS5 rowid to message seq across append, delete, and search', () => {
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

    // Delete s1: purges s1 FTS rows by rowid while leaving s2 intact
    assert.equal(store.deleteSession(s1.id), true);
    assert.equal(store.searchMessageHistory({ query: 'alpha', limit: 5 }).length, 0);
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

      // Search and delete work on migrated rows
      assert.equal(migratedStore.searchMessageHistory({ query: '东京酒店', limit: 5 }).length, 1);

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
      assert.equal(reopenedStore.searchMessageHistory({ query: '东京酒店', limit: 5 }).length, 0);
      assert.equal(reopenedStore.searchMessageHistory({ query: 'beta', limit: 5 }).length, 1);
    } finally {
      reopenedStore.close();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('ManagedSessionStore.searchMessageHistory centers 260-char snippets around late query matches', () => {
  const store = new ManagedSessionStore();
  try {
    const session = store.createSession({ title: 'Long Startup Trace' });
    const padding = 'Initialization step completed without any notable warnings or retries. '.repeat(6);
    const lateMatchText = `${padding}Resolved the SQLite lock timeout by enabling WAL mode and setting busy_timeout = 5000 during connection init.`;
    const msg = store.appendMessage({
      sessionId: session.id,
      role: 'assistant',
      text: lateMatchText,
    });

    const hits = store.searchMessageHistory({ query: 'SQLite lock', limit: 5 });
    assert.equal(hits.length, 1);
    assert.equal(hits[0]!.messageId, msg.id);
    assert.ok(hits[0]!.snippet.length <= 260, `Expected snippet <= 260 chars, got ${hits[0]!.snippet.length}`);
    assert.match(hits[0]!.snippet, /SQLite lock/i);
    assert.ok(hits[0]!.snippet.startsWith('…'), 'Expected leading ellipsis for late match snippet');

    const cjkPadding = '系统初始化阶段已完成全部基础配置与健康检查，暂未发现异常情况。'.repeat(12);
    const cjkMsg = store.appendMessage({
      sessionId: session.id,
      role: 'user',
      text: `${cjkPadding}最后确认东京酒店预订已经同步到日程表。`,
    });
    const cjkHits = store.searchMessageHistory({ query: '东京酒店', limit: 5 });
    assert.equal(cjkHits.length, 1);
    assert.equal(cjkHits[0]!.messageId, cjkMsg.id);
    assert.ok(cjkHits[0]!.snippet.length <= 260);
    assert.ok(cjkHits[0]!.snippet.includes('东京酒店'));
    assert.ok(cjkHits[0]!.snippet.startsWith('…'));
  } finally {
    store.close();
  }
});

test('ManagedSessionStore.searchMessageHistory clamps limit to 50 and supports probeOverflow (limit + 1)', () => {
  const store = new ManagedSessionStore();
  try {
    const session = store.createSession({ title: 'Deployment flood' });
    for (let i = 1; i <= 55; i += 1) {
      store.appendMessage({
        sessionId: session.id,
        role: i % 2 === 0 ? 'assistant' : 'user',
        text: `Canary deployment checklist entry #${i} verified.`,
      });
    }

    const page12 = store.searchMessageHistory({ query: 'deployment', limit: 12 });
    assert.equal(page12.length, 12);

    const probe12 = store.searchMessageHistory({
      query: 'deployment',
      limit: 12,
      probeOverflow: true,
    });
    assert.equal(probe12.length, 13);

    const capped50 = store.searchMessageHistory({ query: 'deployment', limit: 99 });
    assert.equal(capped50.length, 50);

    const probe50 = store.searchMessageHistory({
      query: 'deployment',
      limit: 99,
      probeOverflow: true,
    });
    assert.equal(probe50.length, 51);
  } finally {
    store.close();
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

test('ManagedSessionStore.migrateLegacyPlaintextSecrets migrates and scrubs once secretStore transitions to ready and is idempotent', () => {
  const dir = mkdtempSync(join(tmpdir(), 'hi0-session-deferred-migrate-'));
  const dbPath = join(dir, 'legacy-deferred.sqlite');
  const legacyApiKey = 'sk-deferred-plaintext-openai-1234';
  const legacyOAuthAccess = 'deferred_plaintext_oauth_access_5678';
  const legacyOAuthRefresh = 'deferred_plaintext_oauth_refresh_9012';

  try {
    // 1. Seed legacy plaintext rows without a secret store
    const unvaulted = new ManagedSessionStore({ dbPath });
    try {
      unvaulted.updateProviderConfig({ provider: 'openai', apiKey: legacyApiKey, setActive: true });
      unvaulted.setOAuthCredentials('codex', {
        accessToken: legacyOAuthAccess,
        refreshToken: legacyOAuthRefresh,
        accountLabel: 'deferred@example.com',
        setActive: false,
      });
    } finally {
      unvaulted.close();
    }

    // 2. Open store while secretStore.isReady() is false (simulating in-flight async DPAPI warmup)
    let ready = false;
    const vaultedApiKeys = new Map<string, string>();
    const vaultedOAuth = new Map<string, { accessToken: string; refreshToken?: string }>();
    const deferredSecretStore = {
      isPersistent: true,
      isReady: () => ready,
      handles: () => true,
      get: (providerId: string) => vaultedApiKeys.get(providerId) ?? null,
      set: (providerId: string, secret: string) => {
        vaultedApiKeys.set(providerId, secret);
      },
      delete: (providerId: string) => {
        vaultedApiKeys.delete(providerId);
      },
      getOAuth: (providerId: string) => vaultedOAuth.get(providerId) ?? null,
      setOAuth: (providerId: string, tokens: { accessToken: string; refreshToken?: string }) => {
        vaultedOAuth.set(providerId, { ...tokens });
      },
      deleteOAuth: (providerId: string) => {
        vaultedOAuth.delete(providerId);
      },
      listSecrets: () => [
        ...vaultedApiKeys.values(),
        ...[...vaultedOAuth.values()].flatMap((p) =>
          [p.accessToken, p.refreshToken].filter((v): v is string => Boolean(v)),
        ),
      ],
    };

    const store = new ManagedSessionStore({
      dbPath,
      secretStore: deferredSecretStore,
    });
    try {
      // Constructor skipped migration because secretStore was not ready yet
      assert.equal(vaultedApiKeys.size, 0);
      assert.equal(vaultedOAuth.size, 0);
      assert.equal(store.migrateLegacyPlaintextSecrets(), false);

      const preRows = store.db
        .prepare(
          'SELECT provider_id, api_key, oauth_access_token, oauth_refresh_token FROM provider_credentials',
        )
        .all() as Array<{
        provider_id: string;
        api_key: string | null;
        oauth_access_token: string | null;
        oauth_refresh_token: string | null;
      }>;
      assert.equal(
        preRows.find((r) => r.provider_id === 'openai')?.api_key,
        legacyApiKey,
        'legacy plaintext key should remain intact while vault is not ready',
      );

      // 3. Vault warmup completes -> trigger public migrateLegacyPlaintextSecrets()
      ready = true;
      assert.equal(store.migrateLegacyPlaintextSecrets(), true);
      assert.equal(vaultedApiKeys.get('openai'), legacyApiKey);
      assert.equal(vaultedOAuth.get('codex')?.accessToken, legacyOAuthAccess);
      assert.equal(vaultedOAuth.get('codex')?.refreshToken, legacyOAuthRefresh);

      const postRows = store.db
        .prepare(
          'SELECT provider_id, api_key, oauth_access_token, oauth_refresh_token FROM provider_credentials',
        )
        .all() as Array<{
        provider_id: string;
        api_key: string | null;
        oauth_access_token: string | null;
        oauth_refresh_token: string | null;
      }>;
      for (const row of postRows) {
        assert.equal(row.api_key, null);
        assert.equal(row.oauth_access_token, null);
        assert.equal(row.oauth_refresh_token, null);
      }

      // 4. Subsequent calls are idempotent no-ops
      assert.equal(store.migrateLegacyPlaintextSecrets(), false);
    } finally {
      store.close();
    }

    // 5. Calling after close() is a safe no-op
    assert.equal(store.migrateLegacyPlaintextSecrets(), false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('ManagedSessionStore retains pending deltas across transient SQLITE_BUSY/SQLITE_IOERR timer flushes and discards on permanent errors', async () => {
  const uncaught: unknown[] = [];
  const unhandled: unknown[] = [];
  const onUncaught = (err: unknown) => uncaught.push(err);
  const onUnhandled = (reason: unknown) => unhandled.push(reason);
  process.on('uncaughtException', onUncaught);
  process.on('unhandledRejection', onUnhandled);

  const warnings: unknown[][] = [];
  const errors: unknown[][] = [];
  const origWarn = console.warn;
  const origError = console.error;
  console.warn = (...args: unknown[]) => warnings.push(args);
  console.error = (...args: unknown[]) => errors.push(args);

  const store = new ManagedSessionStore({
    deltaCoalesceWindowMs: 120,
    liveDeltaCoalesceWindowMs: 120,
  });

  try {
    const session = store.createSession({ title: 'Delta Retry Session' });
    const received: Array<{ seq: number; type: string; delta?: string }> = [];
    store.subscribe((ev) => {
      received.push({
        seq: ev.seq,
        type: ev.type,
        delta: 'delta' in ev ? (ev.delta as string) : undefined,
      });
    }, { sessionId: session.id });

    // Leading-edge flush consumes cooldown so subsequent deltas buffer into pendingDeltasBySession
    store.enqueueDeltaEvent({
      type: 'text.delta',
      sessionId: session.id,
      turnId: 't1',
      delta: 'lead-',
    });
    assert.equal(received.length, 1);
    assert.equal(received[0]!.delta, 'lead-');

    const internal = store as unknown as {
      stmtInsertEvent: { run: (...args: unknown[]) => unknown };
      pendingDeltasBySession: Map<string, { entries: unknown[]; bytes: number }>;
    };
    const origRun = internal.stmtInsertEvent.run.bind(internal.stmtInsertEvent);
    let busyFailuresLeft = 1;
    let ioerrFailuresLeft = 1;
    let permFailureLeft = 0;
    let resolveBusyFired!: () => void;
    const busyFired = new Promise<void>((res) => {
      resolveBusyFired = res;
    });

    internal.stmtInsertEvent.run = (...args: unknown[]) => {
      if (busyFailuresLeft > 0) {
        busyFailuresLeft -= 1;
        if (busyFailuresLeft === 0) {
          resolveBusyFired();
        }
        const err = new Error('SQLITE_BUSY: database is locked') as Error & { errcode: number };
        err.errcode = 5;
        throw err;
      }
      if (ioerrFailuresLeft > 0) {
        ioerrFailuresLeft -= 1;
        const err = new Error('SQLITE_IOERR: disk I/O error') as Error & { errcode: number };
        err.errcode = 10;
        throw err;
      }
      if (permFailureLeft > 0) {
        permFailureLeft -= 1;
        const err = new Error('SQLITE_FULL: database or disk is full') as Error & { errcode: number };
        err.errcode = 13;
        throw err;
      }
      return origRun(...args);
    };

    // Enqueue two distinct delta types so flushPendingDeltas uses runInSavepoint
    store.enqueueDeltaEvent({
      type: 'text.delta',
      sessionId: session.id,
      turnId: 't1',
      delta: 'part1-',
    });
    store.enqueueDeltaEvent({
      type: 'thought.delta',
      sessionId: session.id,
      turnId: 't1',
      delta: 'think1',
    });

    // Wait deterministically for first timer fire (fails with SQLITE_BUSY), then append another delta while retained
    let busyTimeout: ReturnType<typeof setTimeout> | null = null;
    try {
      await Promise.race([
        busyFired,
        new Promise<never>((_, reject) => {
          busyTimeout = setTimeout(() => reject(new Error('Timed out waiting for SQLITE_BUSY flush')), 2000);
        }),
      ]);
    } finally {
      if (busyTimeout !== null) clearTimeout(busyTimeout);
    }
    assert.equal(busyFailuresLeft, 0);
    assert.ok(
      internal.pendingDeltasBySession.has(session.id),
      'Pending deltas must remain buffered after transient flush error',
    );
    store.enqueueDeltaEvent({
      type: 'thought.delta',
      sessionId: session.id,
      turnId: 't1',
      delta: '-think2',
    });

    // Wait for backoff retries (50ms + 100ms) to clear SQLITE_IOERR and commit
    const deadline = Date.now() + 2000;
    while (internal.pendingDeltasBySession.has(session.id) && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 20));
    }

    assert.equal(ioerrFailuresLeft, 0);
    assert.equal(internal.pendingDeltasBySession.has(session.id), false);
    assert.ok(warnings.length >= 2, `Expected >= 2 transient warnings, got ${warnings.length}`);

    const replayed = store.listEventsAfter(0, session.id);
    const replayedDeltas = replayed.filter(
      (ev) => ev.type === 'text.delta' || ev.type === 'thought.delta',
    );
    assert.deepEqual(
      replayedDeltas.map((ev) => ({
        type: ev.type,
        delta: 'delta' in ev ? ev.delta : undefined,
      })),
      [
        { type: 'text.delta', delta: 'lead-' },
        { type: 'text.delta', delta: 'part1-' },
        { type: 'thought.delta', delta: 'think1-think2' },
      ],
    );
    // Monotonic seq preserved
    for (let i = 1; i < replayed.length; i += 1) {
      assert.ok(replayed[i]!.seq > replayed[i - 1]!.seq);
    }
    assert.equal(received.length, 3);

    // Non-transient error (SQLITE_FULL) logs error and drops unflushable buffer without crashing.
    // First consume the leading-edge cooldown so the next delta is guaranteed to buffer for the timer flush.
    store.enqueueDeltaEvent({
      type: 'text.delta',
      sessionId: session.id,
      turnId: 't2',
      delta: 'perm-lead-',
    });
    store.enqueueDeltaEvent({
      type: 'text.delta',
      sessionId: session.id,
      turnId: 't2',
      delta: 'drop-me',
    });
    assert.equal(
      internal.pendingDeltasBySession.has(session.id),
      true,
      'Expected second delta within coalesce window to buffer for timer flush',
    );
    permFailureLeft = 1;
    const permDeadline = Date.now() + 2000;
    while (
      (permFailureLeft > 0 || internal.pendingDeltasBySession.has(session.id)) &&
      Date.now() < permDeadline
    ) {
      await new Promise((r) => setTimeout(r, 15));
    }
    assert.equal(permFailureLeft, 0);
    assert.equal(internal.pendingDeltasBySession.has(session.id), false);
    assert.ok(errors.length >= 1, 'Expected permanent flush failure to be logged');
  } finally {
    store.close();
    console.warn = origWarn;
    console.error = origError;
    process.off('uncaughtException', onUncaught);
    process.off('unhandledRejection', onUnhandled);
  }

  assert.deepEqual(uncaught, [], 'Expected no uncaughtException events');
  assert.deepEqual(unhandled, [], 'Expected no unhandledRejection events');
});

test('ManagedSessionStore isolates throwing event subscribers on global and session channels during flush timers', async () => {
  const uncaught: unknown[] = [];
  const unhandled: unknown[] = [];
  const onUncaught = (err: unknown) => uncaught.push(err);
  const onUnhandled = (reason: unknown) => unhandled.push(reason);
  process.on('uncaughtException', onUncaught);
  process.on('unhandledRejection', onUnhandled);

  const errors: unknown[][] = [];
  const origError = console.error;
  console.error = (...args: unknown[]) => errors.push(args);

  const store = new ManagedSessionStore({
    deltaCoalesceWindowMs: 120,
    liveDeltaCoalesceWindowMs: 120,
  });

  try {
    const session = store.createSession({ title: 'Subscriber Isolation' });
    const globalReceived: string[] = [];
    const sessionReceived: string[] = [];

    // Register throwing listeners BEFORE healthy listeners on both channels
    store.subscribe(() => {
      throw new Error('global subscriber boom');
    });
    store.subscribe((ev) => {
      if ('delta' in ev && typeof ev.delta === 'string') {
        globalReceived.push(ev.delta);
      }
    });
    store.subscribe(() => {
      throw new Error('session subscriber boom');
    }, { sessionId: session.id });
    store.subscribe((ev) => {
      if ('delta' in ev && typeof ev.delta === 'string') {
        sessionReceived.push(ev.delta);
      }
    }, { sessionId: session.id });

    // Leading-edge synchronous emit
    store.enqueueDeltaEvent({
      type: 'text.delta',
      sessionId: session.id,
      turnId: 't1',
      delta: 'first',
    });
    // Coalesced timer-driven emit
    store.enqueueDeltaEvent({
      type: 'text.delta',
      sessionId: session.id,
      turnId: 't1',
      delta: 'second',
    });

    const deadline = Date.now() + 2000;
    while (
      (globalReceived.length < 2 || sessionReceived.length < 2) &&
      Date.now() < deadline
    ) {
      await new Promise((r) => setTimeout(r, 15));
    }

    assert.deepEqual(globalReceived, ['first', 'second']);
    assert.deepEqual(sessionReceived, ['first', 'second']);
    assert.ok(errors.length >= 4, `Expected subscriber errors to be logged, got ${errors.length}`);
  } finally {
    store.close();
    console.error = origError;
    process.off('uncaughtException', onUncaught);
    process.off('unhandledRejection', onUnhandled);
  }

  assert.deepEqual(uncaught, [], 'Expected no uncaughtException events');
  assert.deepEqual(unhandled, [], 'Expected no unhandledRejection events');
});

test('ManagedSessionStore supports main vs task virtual desktops, slot allocation, close/reopen, and excludeSessionIds claiming', () => {
  const store = new ManagedSessionStore();
  try {
    const main1 = store.getOrCreateMainSession();
    const main2 = store.getOrCreateMainSession();
    assert.equal(main1.id, main2.id);
    assert.equal(main1.sessionKind, 'main');
    assert.equal(main1.desktopSlot, 0);

    const d1 = store.createSession({ title: 'Task 1', sessionKind: 'task', parentSessionId: main1.id });
    const d2 = store.createSession({ title: 'Task 2', sessionKind: 'task', parentSessionId: main1.id });
    assert.equal(d1.sessionKind, 'task');
    assert.equal(d1.desktopSlot, 1);
    assert.equal(d1.parentSessionId, main1.id);
    assert.equal(d2.desktopSlot, 2);
    assert.deepEqual(
      store.listOpenTaskDesktops().map((s) => [s.id, s.desktopSlot]),
      [
        [d1.id, 1],
        [d2.id, 2],
      ],
    );

    // Closing Desktop 1 removes it from open task desktops while preserving history
    const closed1 = store.closeDesktopSession(d1.id);
    assert.ok(closed1?.desktopClosedAt);
    assert.deepEqual(
      store.listOpenTaskDesktops().map((s) => s.id),
      [d2.id],
    );
    assert.ok(store.getSession(d1.id));

    // Reopening Desktop 1 restores it with a fresh slot
    const reopened1 = store.reopenDesktopSession(d1.id);
    assert.equal(reopened1?.desktopClosedAt ?? null, null);
    assert.equal(reopened1?.desktopSlot, 1);
    assert.deepEqual(
      store.listOpenTaskDesktops().map((s) => s.id),
      [d1.id, d2.id],
    );

    // claimNextReadyTask skips busy sessions when excludeSessionIds is provided
    const tUrgentD1 = store.enqueueTask({ sessionId: d1.id, prompt: 'Urgent on D1', priority: 'URGENT' });
    const tMedD2 = store.enqueueTask({ sessionId: d2.id, prompt: 'Medium on D2', priority: 'MEDIUM' });
    const claimedWhileD1Busy = store.claimNextReadyTask(Date.now(), { excludeSessionIds: [d1.id] });
    assert.equal(claimedWhileD1Busy?.id, tMedD2.id);
    const claimedOnceD1Free = store.claimNextReadyTask(Date.now());
    assert.equal(claimedOnceD1Free?.id, tUrgentD1.id);
  } finally {
    store.close();
  }
});

test('ManagedSessionStore prunes superseded delta events to newest 200 per session on turn.completed and turn.failed while preserving non-delta events', () => {
  const store = new ManagedSessionStore();
  try {
    const sessionA = store.createSession({ title: 'Delta Prune A' });
    const sessionB = store.createSession({ title: 'Delta Prune B' });
    const sessionC = store.createSession({ title: 'Delta Boundary C' });

    const deltaTypes = ['text.delta', 'thought.delta', 'sidecar.delta'] as const;
    const insertedDeltasA: number[] = [];
    const insertedDeltasB: number[] = [];
    const insertedDeltasC: number[] = [];
    const insertedNonDeltasA: number[] = [];
    const insertedNonDeltasB: number[] = [];

    // Seed sessionA with 245 deltas interleaved with non-delta events
    for (let i = 0; i < 245; i += 1) {
      if (i % 10 === 0) {
        const nonDelta = store.appendEvent({
          type: 'turn.started',
          sessionId: sessionA.id,
          turnId: `a_turn_${i}`,
        });
        insertedNonDeltasA.push(nonDelta.seq);
      }
      const deltaType = deltaTypes[i % deltaTypes.length]!;
      const ev =
        deltaType === 'sidecar.delta'
          ? store.appendEvent({
              type: 'sidecar.delta',
              sessionId: sessionA.id,
              queryId: `q_a_${i}`,
              delta: `a-${i}`,
            })
          : store.appendEvent({
              type: deltaType,
              sessionId: sessionA.id,
              turnId: 'a_turn',
              delta: `a-${i}`,
            });
      insertedDeltasA.push(ev.seq);
    }

    // Seed sessionB with 230 deltas interleaved with non-delta events
    for (let i = 0; i < 230; i += 1) {
      if (i % 15 === 0) {
        const nonDelta = store.appendEvent({
          type: 'turn.heartbeat',
          sessionId: sessionB.id,
          turnId: 'b_turn',
          phase: 'thinking',
          elapsedMs: i * 100,
        });
        insertedNonDeltasB.push(nonDelta.seq);
      }
      const deltaType = deltaTypes[i % deltaTypes.length]!;
      const ev =
        deltaType === 'sidecar.delta'
          ? store.appendEvent({
              type: 'sidecar.delta',
              sessionId: sessionB.id,
              queryId: `q_b_${i}`,
              delta: `b-${i}`,
            })
          : store.appendEvent({
              type: deltaType,
              sessionId: sessionB.id,
              turnId: 'b_turn',
              delta: `b-${i}`,
            });
      insertedDeltasB.push(ev.seq);
    }

    // Seed sessionC with exactly 200 deltas (boundary: none should be pruned)
    for (let i = 0; i < 200; i += 1) {
      const ev = store.appendEvent({
        type: 'text.delta',
        sessionId: sessionC.id,
        turnId: 'c_turn',
        delta: `c-${i}`,
      });
      insertedDeltasC.push(ev.seq);
    }

    // Trigger turn.completed on sessionA -> prunes sessionA only
    const completedA = store.appendEvent({
      type: 'turn.completed',
      sessionId: sessionA.id,
      turnId: 'a_turn',
      stopReason: 'end_turn',
    });
    insertedNonDeltasA.push(completedA.seq);

    const remainingEventsA = store.listEventsAfter(0, sessionA.id, 5000);
    const remainingDeltasA = remainingEventsA
      .filter((e) => e.type === 'text.delta' || e.type === 'thought.delta' || e.type === 'sidecar.delta')
      .map((e) => e.seq);
    const remainingNonDeltasA = remainingEventsA
      .filter((e) => e.type !== 'text.delta' && e.type !== 'thought.delta' && e.type !== 'sidecar.delta')
      .map((e) => e.seq);

    assert.equal(remainingDeltasA.length, 200);
    assert.deepEqual(remainingDeltasA, insertedDeltasA.slice(-200));
    for (const seq of insertedNonDeltasA) {
      assert.ok(remainingNonDeltasA.includes(seq), `Expected non-delta seq ${seq} in sessionA to remain`);
    }

    // SessionB must remain completely unpruned until its own terminal event
    const prePruneDeltasB = store
      .listEventsAfter(0, sessionB.id, 5000)
      .filter((e) => e.type === 'text.delta' || e.type === 'thought.delta' || e.type === 'sidecar.delta')
      .map((e) => e.seq);
    assert.equal(prePruneDeltasB.length, 230);

    // Trigger turn.failed on sessionB -> prunes sessionB to newest 200 deltas
    const failedB = store.appendEvent({
      type: 'turn.failed',
      sessionId: sessionB.id,
      turnId: 'b_turn',
      error: 'simulated turn failure',
    });
    insertedNonDeltasB.push(failedB.seq);

    const remainingEventsB = store.listEventsAfter(0, sessionB.id, 5000);
    const remainingDeltasB = remainingEventsB
      .filter((e) => e.type === 'text.delta' || e.type === 'thought.delta' || e.type === 'sidecar.delta')
      .map((e) => e.seq);
    const remainingNonDeltasB = remainingEventsB
      .filter((e) => e.type !== 'text.delta' && e.type !== 'thought.delta' && e.type !== 'sidecar.delta')
      .map((e) => e.seq);

    assert.equal(remainingDeltasB.length, 200);
    assert.deepEqual(remainingDeltasB, insertedDeltasB.slice(-200));
    for (const seq of insertedNonDeltasB) {
      assert.ok(remainingNonDeltasB.includes(seq), `Expected non-delta seq ${seq} in sessionB to remain`);
    }

    // Trigger turn.completed on sessionC (exactly 200 deltas) -> no deltas deleted
    store.appendEvent({
      type: 'turn.completed',
      sessionId: sessionC.id,
      turnId: 'c_turn',
      stopReason: 'end_turn',
    });
    const remainingDeltasC = store
      .listEventsAfter(0, sessionC.id, 5000)
      .filter((e) => e.type === 'text.delta' || e.type === 'thought.delta' || e.type === 'sidecar.delta')
      .map((e) => e.seq);
    assert.deepEqual(remainingDeltasC, insertedDeltasC);
  } finally {
    store.close();
  }
});

test('ManagedSessionStore delta pruning uses partial index idx_managed_events_session_delta_seq and stays sub-millisecond at 50,000 non-delta rows', () => {
  const store = new ManagedSessionStore();
  try {
    const session = store.createSession({ title: 'Delta Prune Query Plan & Perf' });

    // Verify EXPLAIN QUERY PLAN for both cutoff SELECT and range DELETE
    const cutoffPlanRows = store.db
      .prepare(
        `EXPLAIN QUERY PLAN
         SELECT seq
         FROM managed_events
         WHERE session_id = ?
           AND type IN ('text.delta', 'thought.delta', 'sidecar.delta')
         ORDER BY seq DESC
         LIMIT 1 OFFSET 200`,
      )
      .all(session.id) as Array<{ detail?: string }>;
    const cutoffPlan = cutoffPlanRows.map((r) => String(r.detail ?? '')).join('\n');
    assert.match(
      cutoffPlan,
      /idx_managed_events_session_delta_seq/i,
      `Expected cutoff SELECT to use idx_managed_events_session_delta_seq, got: ${cutoffPlan}`,
    );
    assert.doesNotMatch(
      cutoffPlan,
      /idx_managed_events_session_seq/i,
      `Cutoff SELECT must not fall back to idx_managed_events_session_seq, got: ${cutoffPlan}`,
    );
    assert.doesNotMatch(
      cutoffPlan,
      /USE TEMP B-TREE/i,
      `Cutoff SELECT must not require a temporary B-tree sort, got: ${cutoffPlan}`,
    );

    const deletePlanRows = store.db
      .prepare(
        `EXPLAIN QUERY PLAN
         DELETE FROM managed_events
         WHERE session_id = ?
           AND type IN ('text.delta', 'thought.delta', 'sidecar.delta')
           AND seq <= ?`,
      )
      .all(session.id, 100) as Array<{ detail?: string }>;
    const deletePlan = deletePlanRows.map((r) => String(r.detail ?? '')).join('\n');
    assert.match(
      deletePlan,
      /idx_managed_events_session_delta_seq/i,
      `Expected range DELETE to use idx_managed_events_session_delta_seq, got: ${deletePlan}`,
    );
    assert.doesNotMatch(
      deletePlan,
      /idx_managed_events_session_seq/i,
      `Range DELETE must not fall back to idx_managed_events_session_seq, got: ${deletePlan}`,
    );

    // Seed 50,000 non-delta rows + 220 delta rows for the session in a single transaction
    const insertRaw = store.db.prepare(
      `INSERT INTO managed_events (session_id, type, payload_json, timestamp)
       VALUES (?, ?, ?, ?)`,
    );
    const now = Date.now();
    store.db.exec('BEGIN');
    try {
      const nonDeltaPayload = JSON.stringify({
        type: 'turn.heartbeat',
        sessionId: session.id,
        turnId: 'bulk_turn',
        phase: 'thinking',
        elapsedMs: 1000,
      });
      for (let i = 0; i < 50_000; i += 1) {
        insertRaw.run(session.id, 'turn.heartbeat', nonDeltaPayload, now + i);
      }
      const deltaPayload = JSON.stringify({
        type: 'text.delta',
        sessionId: session.id,
        turnId: 'bulk_turn',
        delta: 'chunk',
      });
      for (let i = 0; i < 220; i += 1) {
        insertRaw.run(session.id, 'text.delta', deltaPayload, now + 50_000 + i);
      }
      store.db.exec('COMMIT');
    } catch (err) {
      store.db.exec('ROLLBACK');
      throw err;
    }

    // Warm-up prune
    store.appendEvent({
      type: 'turn.completed',
      sessionId: session.id,
      turnId: 'warmup_turn',
      stopReason: 'end_turn',
    });

    // Measure repeated prunes (inserting 10 extra deltas before each turn.completed)
    const durationsMs: number[] = [];
    for (let run = 0; run < 21; run += 1) {
      for (let j = 0; j < 10; j += 1) {
        store.appendEvent({
          type: 'text.delta',
          sessionId: session.id,
          turnId: `bench_turn_${run}`,
          delta: `d-${run}-${j}`,
        });
      }
      const t0 = performance.now();
      store.appendEvent({
        type: 'turn.completed',
        sessionId: session.id,
        turnId: `bench_turn_${run}`,
        stopReason: 'end_turn',
      });
      durationsMs.push(performance.now() - t0);
    }

    durationsMs.sort((a, b) => a - b);
    const medianMs = durationsMs[Math.floor(durationsMs.length / 2)]!;
    assert.ok(
      medianMs < 1,
      `Expected sub-millisecond median pruning at 50,000 non-delta rows, got ${medianMs.toFixed(3)} ms (samples: ${durationsMs.slice(0, 5).map((d) => d.toFixed(3)).join(', ')})`,
    );

    // Confirm exact row counts after pruning
    const deltaCountRow = store.db
      .prepare(
        `SELECT COUNT(*) AS cnt
         FROM managed_events
         WHERE session_id = ?
           AND type IN ('text.delta', 'thought.delta', 'sidecar.delta')`,
      )
      .get(session.id) as { cnt: number };
    const nonDeltaCountRow = store.db
      .prepare(
        `SELECT COUNT(*) AS cnt
         FROM managed_events
         WHERE session_id = ?
           AND type NOT IN ('text.delta', 'thought.delta', 'sidecar.delta')`,
      )
      .get(session.id) as { cnt: number };
    assert.equal(deltaCountRow.cnt, 200);
    assert.ok(nonDeltaCountRow.cnt >= 50_022);
  } finally {
    store.close();
  }
});

test('ManagedSessionStore stamps redaction_version, migrates legacy tables, and still redacts version 0 rows on read', () => {
  const rootDir = mkdtempSync(join(tmpdir(), 'hi0-session-store-redaction-ver-'));
  const dbPath = join(rootDir, 'managed-agent.sqlite');

  // 1. Create a legacy DB missing redaction_version on managed_messages and managed_events
  const legacyDb = openManagedSqliteDb(dbPath);
  try {
    legacyDb.exec(`
      CREATE TABLE managed_sessions (
        id TEXT PRIMARY KEY,
        agent_id TEXT NOT NULL,
        title TEXT NOT NULL,
        status TEXT NOT NULL DEFAULT 'idle',
        provider TEXT NOT NULL DEFAULT 'gemini',
        model TEXT NOT NULL DEFAULT 'gemini-2.5-flash',
        last_message_preview TEXT,
        pending_question_json TEXT,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      );
      CREATE TABLE managed_messages (
        seq INTEGER PRIMARY KEY AUTOINCREMENT,
        id TEXT NOT NULL UNIQUE,
        session_id TEXT NOT NULL,
        role TEXT NOT NULL,
        text TEXT NOT NULL,
        thought TEXT,
        mode TEXT,
        tool_traces_json TEXT,
        stop_reason TEXT,
        created_at INTEGER NOT NULL
      );
      CREATE TABLE managed_events (
        seq INTEGER PRIMARY KEY AUTOINCREMENT,
        session_id TEXT NOT NULL,
        type TEXT NOT NULL,
        payload_json TEXT NOT NULL,
        timestamp INTEGER NOT NULL
      );
    `);

    const now = Date.now();
    legacyDb
      .prepare(
        `INSERT INTO managed_sessions (id, agent_id, title, status, provider, model, created_at, updated_at)
         VALUES (?, ?, ?, 'idle', 'gemini', 'gemini-2.5-flash', ?, ?)`,
      )
      .run('sess_legacy', DEFAULT_AGENT_BLUEPRINT_ID, 'Legacy', now, now);

    // Insert unscrubbed legacy rows containing raw secret patterns
    legacyDb
      .prepare(
        `INSERT INTO managed_messages (id, session_id, role, text, thought, tool_traces_json, created_at)
         VALUES (?, ?, 'assistant', ?, ?, ?, ?)`,
      )
      .run(
        'mmsg_legacy_1',
        'sess_legacy',
        'Leaked key sk-ant-legacy-secret-1234567890abcdef and Bearer tok_legacy_bearer_abcdef123456',
        'Thinking about AIzaSyLegacyGoogleApiKey1234567890',
        JSON.stringify([
          {
            toolCallId: 'tc_1',
            toolName: 'bash',
            args: { cmd: 'curl -H "Authorization: Bearer supersecret_legacy_token_9999"' },
            resultPreview: 'ghp_1234567890abcdefghij1234567890ab',
            status: 'completed',
          },
        ]),
        now,
      );

    legacyDb
      .prepare(
        `INSERT INTO managed_events (session_id, type, payload_json, timestamp)
         VALUES (?, ?, ?, ?)`,
      )
      .run(
        'sess_legacy',
        'text.delta',
        JSON.stringify({ delta: 'Legacy event sk-proj-legacy-event-secret-9876543210' }),
        now,
      );
  } finally {
    legacyDb.close();
  }

  // 2. Open with ManagedSessionStore -> additive migration adds redaction_version DEFAULT 0
  const store = new ManagedSessionStore({ dbPath });
  try {
    const legacyMsgVer = store.db
      .prepare('SELECT redaction_version FROM managed_messages WHERE id = ?')
      .get('mmsg_legacy_1') as { redaction_version: number };
    assert.equal(legacyMsgVer.redaction_version, 0);

    const legacyEvtVer = store.db
      .prepare('SELECT redaction_version FROM managed_events WHERE session_id = ? LIMIT 1')
      .get('sess_legacy') as { redaction_version: number };
    assert.equal(legacyEvtVer.redaction_version, 0);

    // Reading legacy version 0 message row must still redact all regex patterns
    const messages = store.listMessages('sess_legacy');
    assert.equal(messages.length, 1);
    const hydrated = messages[0]!;
    assert.ok(!hydrated.text.includes('sk-ant-legacy-secret-1234567890abcdef'));
    assert.ok(!hydrated.text.includes('tok_legacy_bearer_abcdef123456'));
    assert.ok(hydrated.text.includes('[REDACTED]'));
    assert.ok(!hydrated.thought?.includes('AIzaSyLegacyGoogleApiKey1234567890'));
    assert.ok(hydrated.thought?.includes('[REDACTED]'));
    const traceJson = JSON.stringify(hydrated.toolTraces ?? []);
    assert.ok(!traceJson.includes('supersecret_legacy_token_9999'));
    assert.ok(!traceJson.includes('ghp_1234567890abcdefghij1234567890ab'));

    // Reading legacy version 0 event row must still redact all regex patterns
    const events = store.listEventsAfter(0, 'sess_legacy', 50);
    assert.equal(events.length, 1);
    assert.ok(!JSON.stringify(events[0]).includes('sk-proj-legacy-event-secret-9876543210'));
    assert.ok(JSON.stringify(events[0]).includes('[REDACTED]'));

    // 3. New writes are stamped with SECRET_REDACTION_VERSION
    const freshMsg = store.appendMessage({
      sessionId: 'sess_legacy',
      role: 'user',
      text: 'Fresh message with sk-ant-fresh-write-1234567890abcdef',
    });
    const freshMsgVer = store.db
      .prepare('SELECT redaction_version FROM managed_messages WHERE id = ?')
      .get(freshMsg.id) as { redaction_version: number };
    assert.equal(freshMsgVer.redaction_version, SECRET_REDACTION_VERSION);
    assert.ok(!freshMsg.text.includes('sk-ant-fresh-write-1234567890abcdef'));

    const freshEvt = store.appendEvent({
      type: 'turn.heartbeat',
      sessionId: 'sess_legacy',
      turnId: 't_fresh',
      phase: 'thinking',
      elapsedMs: 100,
    });
    const freshEvtVer = store.db
      .prepare('SELECT redaction_version FROM managed_events WHERE seq = ?')
      .get(freshEvt.seq) as { redaction_version: number };
    assert.equal(freshEvtVer.redaction_version, SECRET_REDACTION_VERSION);

    const freshDeltaEvt = store.appendEvent({
      type: 'text.delta',
      sessionId: 'sess_legacy',
      turnId: 't_fresh',
      delta: 'Fresh event with sk-proj-fresh-event-1234567890abcdef',
    });
    assert.ok(!JSON.stringify(freshDeltaEvt).includes('sk-proj-fresh-event-1234567890abcdef'));
  } finally {
    store.close();
    rmSync(rootDir, { recursive: true, force: true });
  }
});

test('ManagedSessionStore redacts newly added provider_credentials API keys when reading rows at current redaction_version', () => {
  const rootDir = mkdtempSync(join(tmpdir(), 'hi0-session-store-rotated-key-'));
  const dbPath = join(rootDir, 'managed-agent.sqlite');
  const store = new ManagedSessionStore({ dbPath });
  try {
    const session = store.createSession({ title: 'Key rotation test' });
    // Choose a token that does NOT match any built-in regex shape (custom opaque provider secret)
    const futureOpaqueKey = 'opaque-custom-provider-key-rotation-778899';

    // Persist message & event BEFORE the key is stored in provider_credentials
    const storedMsg = store.appendMessage({
      sessionId: session.id,
      role: 'assistant',
      text: `Earlier output mentioned ${futureOpaqueKey} before it was configured`,
      thought: `Internal note ${futureOpaqueKey}`,
      toolTraces: [
        {
          callId: 'tc_rot_1',
          toolName: 'read_file',
          status: 'completed',
          startedAt: 100,
          endedAt: 120,
          outputPreview: `file contained ${futureOpaqueKey}`,
        },
      ],
    });
    const storedEvt = store.appendEvent({
      type: 'turn.completed',
      sessionId: session.id,
      turnId: 'turn_rot_1',
      stopReason: 'end_turn',
      message: {
        id: storedMsg.id,
        sessionId: session.id,
        role: 'assistant',
        text: `Event payload with ${futureOpaqueKey}`,
        createdAt: Date.now(),
      },
    });

    // Confirm both rows are stamped with SECRET_REDACTION_VERSION
    const msgVer = store.db
      .prepare('SELECT redaction_version FROM managed_messages WHERE id = ?')
      .get(storedMsg.id) as { redaction_version: number };
    const evtVer = store.db
      .prepare('SELECT redaction_version FROM managed_events WHERE seq = ?')
      .get(storedEvt.seq) as { redaction_version: number };
    assert.equal(msgVer.redaction_version, SECRET_REDACTION_VERSION);
    assert.equal(evtVer.redaction_version, SECRET_REDACTION_VERSION);

    // Now add the opaque key into provider_credentials
    store.updateProviderConfig({
      activeProvider: 'openai',
      apiKey: futureOpaqueKey,
    });

    // Reading the already-versioned message & event must STILL redact the newly added credential
    const readMsgs = store.listMessages(session.id);
    assert.equal(readMsgs.length, 1);
    assert.ok(!readMsgs[0]!.text.includes(futureOpaqueKey));
    assert.ok(readMsgs[0]!.text.includes('[REDACTED]'));
    assert.ok(!readMsgs[0]!.thought?.includes(futureOpaqueKey));
    assert.ok(!JSON.stringify(readMsgs[0]!.toolTraces ?? []).includes(futureOpaqueKey));

    const recentMsgs = store.listRecentMessages(session.id, 2);
    assert.ok(!recentMsgs[0]!.text.includes(futureOpaqueKey));

    const readEvents = store.listEventsAfter(0, session.id, 50);
    const completedEv = readEvents.find((e) => e.seq === storedEvt.seq);
    assert.ok(completedEv);
    assert.ok(!JSON.stringify(completedEv).includes(futureOpaqueKey));
    assert.ok(JSON.stringify(completedEv).includes('[REDACTED]'));
  } finally {
    store.close();
    rmSync(rootDir, { recursive: true, force: true });
  }
});
