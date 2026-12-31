import assert from 'node:assert/strict';
import {
  chmodSync,
  existsSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { ManagedSessionStore } from '@hi0/managed-agent';
import WebSocket, { WebSocketServer } from 'ws';
import { GeminiKeyVault } from '../src/gemini-key-vault.js';
import { createManagedLiveWebSocketController } from '../src/managed-live-ws.js';
import { ProviderSecretVault } from '../src/provider-secret-vault.js';
import { createHubServer } from '../src/server.js';

function collectAllFilesRecursive(dir: string): string[] {
  const results: string[] = [];
  for (const entry of readdirSync(dir)) {
    const full = join(dir, entry);
    const st = statSync(full);
    if (st.isDirectory()) {
      results.push(...collectAllFilesRecursive(full));
    } else {
      results.push(full);
    }
  }
  return results;
}

test('ProviderSecretVault seals all BYOK keys and OAuth tokens with AES-256-GCM (0o600) and syncs gemini with GeminiKeyVault', () => {
  const root = mkdtempSync(join(tmpdir(), 'hi0-provider-vault-'));
  const dataDir = join(root, 'data');

  const geminiKey = 'AIzaSySyncGeminiVaultKey1234567890';
  const openaiKey = 'sk-openai-sealed-vault-key-0001';
  const anthropicKey = 'sk-ant-sealed-vault-key-0002';
  const customRelayKey = 'sk-relay-sealed-vault-key-0003';
  const codexAccess = 'codex_sealed_access_token_0004';
  const codexRefresh = 'codex_sealed_refresh_token_0005';

  try {
    const geminiVault = new GeminiKeyVault({ baseDataDir: dataDir });
    const vault = new ProviderSecretVault({
      baseDataDir: dataDir,
      geminiKeyVault: geminiVault,
    });
    assert.equal(vault.getStorageBackend(), 'encrypted-vault');

    const store = vault.toProviderSecretStore();
    assert.equal(store.handles('gemini'), true);
    assert.equal(store.handles('openai'), true);
    assert.equal(store.handles('anthropic'), true);
    assert.equal(store.handles('codex'), true);
    assert.equal(store.handles('grok'), true);
    assert.equal(store.handles('custom:my-relay'), true);

    store.set('gemini', geminiKey);
    store.set('openai', openaiKey);
    store.set('anthropic', anthropicKey);
    store.set('custom:my-relay', customRelayKey);
    store.setOAuth?.('codex', { accessToken: codexAccess, refreshToken: codexRefresh });

    // Gemini key stays synchronized with GeminiKeyVault for /api/gemini/key
    assert.equal(geminiVault.getKey(), geminiKey);
    assert.equal(geminiVault.getStatus().configured, true);

    // listSecrets returns all vaulted secrets
    const listed = new Set(store.listSecrets?.() ?? []);
    for (const secret of [
      geminiKey,
      openaiKey,
      anthropicKey,
      customRelayKey,
      codexAccess,
      codexRefresh,
    ]) {
      assert.equal(listed.has(secret), true, `listSecrets must include ${secret}`);
    }

    // Verify 0o600 permissions on vault files (POSIX)
    const encFile = join(dataDir, 'vault', 'provider-secrets.enc.json');
    const keyFile = join(dataDir, 'vault', 'provider-secrets.master.key');
    assert.equal(existsSync(encFile), true);
    assert.equal(existsSync(keyFile), true);
    if (process.platform !== 'win32') {
      assert.equal(statSync(encFile).mode & 0o777, 0o600);
      assert.equal(statSync(keyFile).mode & 0o777, 0o600);
    }

    // Verify ZERO plaintext secrets appear in ANY file on disk
    for (const filePath of collectAllFilesRecursive(dataDir)) {
      const bytes = readFileSync(filePath);
      for (const secret of [
        geminiKey,
        openaiKey,
        anthropicKey,
        customRelayKey,
        codexAccess,
        codexRefresh,
      ]) {
        assert.equal(
          bytes.includes(Buffer.from(secret, 'utf8')),
          false,
          `Plaintext secret must never appear in ${filePath}`,
        );
      }
    }

    // Fresh vault instances reload and decrypt cleanly
    const geminiVault2 = new GeminiKeyVault({ baseDataDir: dataDir });
    const vault2 = new ProviderSecretVault({
      baseDataDir: dataDir,
      geminiKeyVault: geminiVault2,
    });
    const store2 = vault2.toProviderSecretStore();
    assert.equal(store2.get('gemini'), geminiKey);
    assert.equal(store2.get('openai'), openaiKey);
    assert.equal(store2.get('anthropic'), anthropicKey);
    assert.equal(store2.get('custom:my-relay'), customRelayKey);
    assert.deepEqual(store2.getOAuth?.('codex'), {
      accessToken: codexAccess,
      refreshToken: codexRefresh,
    });

    // Deletions persist and clean up envelope when empty
    store2.delete('gemini');
    assert.equal(geminiVault2.getKey(), null);
    store2.delete('openai');
    store2.delete('anthropic');
    store2.delete('custom:my-relay');
    store2.deleteOAuth?.('codex');
    assert.equal(existsSync(encFile), false);
    assert.deepEqual(store2.listSecrets?.(), []);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('ProviderSecretVault native helper bridge passes secrets via stdin only and uses a valid account name', () => {
  const root = mkdtempSync(join(tmpdir(), 'hi0-provider-vault-native-'));
  const helperPath = join(root, 'mock-vault-helper.mjs');
  const argvLogPath = join(root, 'argv.log');
  const storePath = join(root, 'store.json');

  writeFileSync(
    helperPath,
    `#!/usr/bin/env node
import { existsSync, readFileSync, writeFileSync, appendFileSync } from 'node:fs';
const args = process.argv.slice(2);
appendFileSync(${JSON.stringify(argvLogPath)}, JSON.stringify(args) + '\\n');
const action = args[1];
const account = args[2];
// Enforce win-shell is_valid_vault_account rules
if (!/^[A-Za-z0-9_.-]{1,128}$/.test(account) || account.startsWith('.') || account.includes('..')) {
  process.exit(1);
}
const store = existsSync(${JSON.stringify(storePath)}) ? JSON.parse(readFileSync(${JSON.stringify(storePath)}, 'utf8')) : {};
if (action === 'get') {
  if (!store[account]) process.exit(2);
  process.stdout.write(store[account]);
  process.exit(0);
}
if (action === 'set') {
  const secret = readFileSync(0, 'utf8').trim();
  store[account] = secret;
  writeFileSync(${JSON.stringify(storePath)}, JSON.stringify(store));
  process.exit(0);
}
if (action === 'delete') {
  delete store[account];
  writeFileSync(${JSON.stringify(storePath)}, JSON.stringify(store));
  process.exit(0);
}
process.exit(1);
`,
    'utf8',
  );
  chmodSync(helperPath, 0o755);

  const relaySecret = 'sk-native-relay-secret-11111';
  const oauthAccess = 'native_oauth_access_22222';
  const oauthRefresh = 'native_oauth_refresh_33333';

  try {
    const vault = new ProviderSecretVault({
      baseDataDir: join(root, 'data'),
      nativeHelperPath: helperPath,
      nativeBackend: 'windows-dpapi',
    });
    assert.equal(vault.getStorageBackend(), 'windows-dpapi');

    const store = vault.toProviderSecretStore();
    store.set('custom:acme-relay', relaySecret);
    store.setOAuth?.('codex', { accessToken: oauthAccess, refreshToken: oauthRefresh });

    const vault2 = new ProviderSecretVault({
      baseDataDir: join(root, 'data'),
      nativeHelperPath: helperPath,
      nativeBackend: 'windows-dpapi',
    });
    const store2 = vault2.toProviderSecretStore();
    assert.equal(store2.get('custom:acme-relay'), relaySecret);
    assert.deepEqual(store2.getOAuth?.('codex'), {
      accessToken: oauthAccess,
      refreshToken: oauthRefresh,
    });

    const argvLog = readFileSync(argvLogPath, 'utf8');
    assert.equal(argvLog.includes(relaySecret), false);
    assert.equal(argvLog.includes(oauthAccess), false);
    assert.equal(argvLog.includes(oauthRefresh), false);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('Hub server encrypts non-Gemini BYOK keys, custom relay keys, and OAuth tokens so SQLite has NULL secret columns', async () => {
  const root = mkdtempSync(join(tmpdir(), 'hi0-hub-vault-e2e-'));
  const dataDir = join(root, 'data');
  const workspaceDir = join(root, 'workspace');
  const sessionToken = 'b'.repeat(48);

  const openaiMarker = 'sk-openai-inert-marker-0002';
  const anthropicMarker = 'sk-ant-inert-marker-0004';
  const relayMarker = 'sk-relay-inert-marker-0003';
  const oauthAccessMarker = 'codex-oauth-access-inert-marker-0005';
  const oauthRefreshMarker = 'codex-oauth-refresh-inert-marker-0006';

  const hub = await createHubServer({
    port: 0,
    baseDataDir: dataDir,
    workspaceDir,
    sessionToken,
  });

  const headers = {
    'content-type': 'application/json',
    authorization: `Bearer ${sessionToken}`,
  };

  try {
    // 1. Configure OpenAI and Anthropic over HTTP
    const openaiRes = await fetch(`${hub.url}/api/managed/providers/config`, {
      method: 'PUT',
      headers,
      body: JSON.stringify({ provider: 'openai', apiKey: openaiMarker, setActive: false }),
    });
    assert.equal(openaiRes.status, 200);
    const openaiText = await openaiRes.text();
    assert.equal(openaiText.includes(openaiMarker), false);

    const anthropicRes = await fetch(`${hub.url}/api/managed/providers/config`, {
      method: 'PUT',
      headers,
      body: JSON.stringify({ provider: 'anthropic', apiKey: anthropicMarker, setActive: false }),
    });
    assert.equal(anthropicRes.status, 200);
    const anthropicText = await anthropicRes.text();
    assert.equal(anthropicText.includes(anthropicMarker), false);

    // 2. Configure custom relay profile over HTTP
    const relayRes = await fetch(`${hub.url}/api/managed/providers/profiles`, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        label: 'Inert Test Relay',
        protocol: 'openai-chat-completions',
        baseUrl: 'https://relay.invalid/v1',
        model: 'inert-model',
        apiKey: relayMarker,
        setActive: false,
      }),
    });
    assert.equal(relayRes.status, 200);
    const relayText = await relayRes.text();
    assert.equal(relayText.includes(relayMarker), false);

    // 3. Verify public provider projection reports configured without leaking raw keys
    const providersRes = await fetch(`${hub.url}/api/managed/providers`, { headers });
    assert.equal(providersRes.status, 200);
    const providersText = await providersRes.text();
    assert.equal(providersText.includes(openaiMarker), false);
    assert.equal(providersText.includes(anthropicMarker), false);
    assert.equal(providersText.includes(relayMarker), false);
    const providersJson = JSON.parse(providersText) as {
      config?: {
        configuredProviders?: Record<string, { hasApiKey?: boolean; maskedApiKey?: string }>;
      };
    };
    assert.equal(providersJson.config?.configuredProviders?.openai?.hasApiKey, true);
    assert.equal(providersJson.config?.configuredProviders?.anthropic?.hasApiKey, true);
    assert.equal(
      providersJson.config?.configuredProviders?.['custom:inert-test-relay']?.hasApiKey,
      true,
    );

    // 4. Close hub, store OAuth token via ManagedSessionStore backed by ProviderSecretVault,
    //    and verify all provider_credentials secret columns in SQLite are strictly NULL
    await hub.close();

    const sqlitePath = join(dataDir, 'managed-agent', 'managed-agent.sqlite');
    assert.equal(existsSync(sqlitePath), true);

    const geminiVault = new GeminiKeyVault({ baseDataDir: dataDir });
    const providerVault = new ProviderSecretVault({
      baseDataDir: dataDir,
      geminiKeyVault: geminiVault,
    });
    const sessionStore = new ManagedSessionStore({
      dbPath: sqlitePath,
      secretStore: providerVault.toProviderSecretStore(),
    });
    try {
      sessionStore.setOAuthCredentials('codex', {
        accessToken: oauthAccessMarker,
        refreshToken: oauthRefreshMarker,
        accountLabel: 'inert-codex@example.com',
        setActive: false,
      });

      // Round-trip resolution works for every provider
      assert.equal(sessionStore.getProviderCredentials('openai').apiKey, openaiMarker);
      assert.equal(sessionStore.getProviderCredentials('anthropic').apiKey, anthropicMarker);
      assert.equal(
        sessionStore.getProviderCredentials('custom:inert-test-relay').apiKey,
        relayMarker,
      );
      assert.equal(sessionStore.getProviderCredentials('codex').oauth?.accessToken, oauthAccessMarker);
      assert.equal(
        sessionStore.getProviderCredentials('codex').oauth?.refreshToken,
        oauthRefreshMarker,
      );
    } finally {
      sessionStore.close();
    }

    // Direct SQLite inspection: api_key, oauth_access_token, oauth_refresh_token are NULL for all rows
    const inspectDb = new DatabaseSync(sqlitePath, { readOnly: true });
    try {
      const rows = inspectDb
        .prepare(
          'SELECT provider_id, api_key, oauth_access_token, oauth_refresh_token FROM provider_credentials',
        )
        .all() as Array<{
        provider_id: string;
        api_key: string | null;
        oauth_access_token: string | null;
        oauth_refresh_token: string | null;
      }>;
      assert.ok(rows.length >= 4);
      for (const row of rows) {
        assert.equal(row.api_key, null, `Expected NULL api_key for ${row.provider_id}`);
        assert.equal(
          row.oauth_access_token,
          null,
          `Expected NULL oauth_access_token for ${row.provider_id}`,
        );
        assert.equal(
          row.oauth_refresh_token,
          null,
          `Expected NULL oauth_refresh_token for ${row.provider_id}`,
        );
      }
    } finally {
      inspectDb.close();
    }

    // Scan EVERY file in baseDataDir: ZERO plaintext secrets anywhere on disk
    for (const filePath of collectAllFilesRecursive(dataDir)) {
      const bytes = readFileSync(filePath);
      for (const secret of [
        openaiMarker,
        anthropicMarker,
        relayMarker,
        oauthAccessMarker,
        oauthRefreshMarker,
      ]) {
        assert.equal(
          bytes.includes(Buffer.from(secret, 'utf8')),
          false,
          `Plaintext secret must NEVER appear in ${filePath}`,
        );
      }
    }
  } finally {
    await hub.close().catch(() => {});
    rmSync(root, { recursive: true, force: true });
  }
});

test('ProviderSecretVault never latches transient native helper read errors and fails closed on writes instead of wiping sibling provider secrets', () => {
  const root = mkdtempSync(join(tmpdir(), 'hi0-provider-vault-transient-'));
  const helperPath = join(root, 'switchable-helper.mjs');
  const statePath = join(root, 'state.json');

  writeFileSync(
    statePath,
    JSON.stringify({ failGet: false, getCalls: 0, setCalls: 0, stored: null }),
    'utf8',
  );
  writeFileSync(
    helperPath,
    `#!/usr/bin/env node
import { readFileSync, writeFileSync } from 'node:fs';
const statePath = ${JSON.stringify(statePath)};
const state = JSON.parse(readFileSync(statePath, 'utf8'));
const action = process.argv[3];
if (action === 'get') {
  state.getCalls += 1;
  writeFileSync(statePath, JSON.stringify(state));
  if (state.failGet) process.exit(1);
  if (!state.stored) process.exit(2);
  process.stdout.write(state.stored);
  process.exit(0);
}
if (action === 'set') {
  state.setCalls += 1;
  state.stored = readFileSync(0, 'utf8').trim();
  writeFileSync(statePath, JSON.stringify(state));
  process.exit(0);
}
if (action === 'delete') {
  state.stored = null;
  writeFileSync(statePath, JSON.stringify(state));
  process.exit(0);
}
process.exit(1);
`,
    'utf8',
  );
  chmodSync(helperPath, 0o755);

  const openaiKey = 'sk-openai-preserved-across-lock-1111';
  const codexAccess = 'codex-access-preserved-across-lock-2222';
  const anthropicKey = 'sk-ant-added-after-unlock-3333';

  try {
    // 1. Seed OpenAI + Codex OAuth into the native helper
    const seedVault = new ProviderSecretVault({
      baseDataDir: join(root, 'data'),
      nativeHelperPath: helperPath,
      nativeBackend: 'macos-keychain',
    });
    seedVault.setApiKey('openai', openaiKey);
    seedVault.setOAuth('codex', { accessToken: codexAccess });

    // 2. Simulate locked keychain (exit code 1 on get) on a fresh Hub restart
    const lockedState = JSON.parse(readFileSync(statePath, 'utf8')) as {
      failGet: boolean;
      getCalls: number;
      setCalls: number;
      stored: string | null;
    };
    lockedState.failGet = true;
    writeFileSync(statePath, JSON.stringify(lockedState), 'utf8');

    const lockedVault = new ProviderSecretVault({
      baseDataDir: join(root, 'data'),
      nativeHelperPath: helperPath,
      nativeBackend: 'macos-keychain',
    });
    assert.equal(lockedVault.getApiKey('openai'), null);

    // 3. Attempting to write Anthropic while initial read failed MUST throw 503 VAULT_UNAVAILABLE
    //    and MUST NOT overwrite `stored` in the native helper!
    const setCallsBefore = (JSON.parse(readFileSync(statePath, 'utf8')) as { setCalls: number }).setCalls;
    assert.throws(
      () => lockedVault.setApiKey('anthropic', anthropicKey),
      (err: unknown) =>
        err instanceof Error &&
        err.name === 'GeminiVaultError' &&
        (err as { code?: string }).code === 'VAULT_UNAVAILABLE' &&
        (err as { statusCode?: number }).statusCode === 503,
    );
    const afterBlockedWrite = JSON.parse(readFileSync(statePath, 'utf8')) as {
      setCalls: number;
      stored: string | null;
    };
    assert.equal(afterBlockedWrite.setCalls, setCallsBefore, 'blocked mutation must never call native set');

    // 4. Once keychain unlocks, the SAME vault instance retries `get`, recovers OpenAI + Codex,
    //    and saves Anthropic alongside them without losing any sibling credentials!
    const unlockedState = JSON.parse(readFileSync(statePath, 'utf8')) as {
      failGet: boolean;
      getCalls: number;
      setCalls: number;
      stored: string | null;
    };
    unlockedState.failGet = false;
    writeFileSync(statePath, JSON.stringify(unlockedState), 'utf8');

    lockedVault.setApiKey('anthropic', anthropicKey);
    assert.equal(lockedVault.getApiKey('openai'), openaiKey);
    assert.equal(lockedVault.getApiKey('anthropic'), anthropicKey);
    assert.equal(lockedVault.getOAuth('codex')?.accessToken, codexAccess);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('ProviderSecretVault.warmupAsync backs off locked-keychain reads, recovers asynchronously after backoff, and keeps writes fail-closed', async () => {
  const root = mkdtempSync(join(tmpdir(), 'hi0-provider-vault-backoff-'));
  const helperPath = join(root, 'switchable-delay-helper.mjs');
  const statePath = join(root, 'state.json');

  const storedPayload = JSON.stringify({
    apiKeys: { openai: 'sk-openai-warmup-recovered-1111' },
    oauth: { codex: { accessToken: 'codex-warmup-recovered-2222' } },
  });

  writeFileSync(
    statePath,
    JSON.stringify({ failGet: true, delayMs: 60, getCalls: 0, setCalls: 0, stored: storedPayload }),
    'utf8',
  );
  writeFileSync(
    helperPath,
    `#!/usr/bin/env node
import { readFileSync, writeFileSync } from 'node:fs';
const statePath = ${JSON.stringify(statePath)};
const state = JSON.parse(readFileSync(statePath, 'utf8'));
const action = process.argv[3];
if (action === 'get') {
  state.getCalls += 1;
  writeFileSync(statePath, JSON.stringify(state));
  setTimeout(() => {
    if (state.failGet) process.exit(1);
    if (!state.stored) process.exit(2);
    process.stdout.write(state.stored);
    process.exit(0);
  }, state.delayMs || 0);
} else if (action === 'set') {
  state.setCalls += 1;
  state.stored = readFileSync(0, 'utf8').trim();
  writeFileSync(statePath, JSON.stringify(state));
  process.exit(0);
} else {
  process.exit(0);
}
`,
    'utf8',
  );
  chmodSync(helperPath, 0o755);

  const readState = () =>
    JSON.parse(readFileSync(statePath, 'utf8')) as {
      failGet: boolean;
      delayMs: number;
      getCalls: number;
      setCalls: number;
      stored: string | null;
    };

  try {
    const vault = new ProviderSecretVault({
      baseDataDir: join(root, 'data'),
      nativeHelperPath: helperPath,
      nativeBackend: 'macos-keychain',
      failureBackoffBaseMs: 50,
      failureBackoffMaxMs: 200,
    });

    // 1. Start non-blocking warmup; concurrent reads return immediately without spawning execFileSync
    const warmupPromise = vault.warmupAsync();
    const readStart = performance.now();
    assert.equal(vault.getApiKey('openai'), null);
    assert.equal(vault.getOAuth('codex'), null);
    assert.ok(performance.now() - readStart < 25, 'reads during in-flight warmup must not block');
    await warmupPromise;
    assert.equal(readState().getCalls, 1);

    // 2. Repeated reads within failure backoff window trigger ZERO additional helper spawns
    for (let i = 0; i < 12; i++) {
      assert.equal(vault.getApiKey('openai'), null);
      assert.equal(vault.getOAuth('codex'), null);
    }
    assert.equal(readState().getCalls, 1, 'reads inside backoff window must not spawn helper');

    // 3. Writes and deletes still fail closed with VAULT_UNAVAILABLE and never overwrite stored payload
    assert.throws(
      () => vault.setApiKey('anthropic', 'sk-ant-should-not-overwrite'),
      (err: unknown) =>
        err instanceof Error &&
        err.name === 'GeminiVaultError' &&
        (err as { code?: string }).code === 'VAULT_UNAVAILABLE',
    );
    assert.throws(
      () => vault.deleteApiKey('openai'),
      (err: unknown) =>
        err instanceof Error &&
        err.name === 'GeminiVaultError' &&
        (err as { code?: string }).code === 'VAULT_UNAVAILABLE',
    );
    assert.equal(readState().setCalls, 0, 'blocked mutations must never call native set');

    // 4. Unlock helper and wait for backoff expiry -> next read triggers one async refresh and recovers secrets
    const unlocked = readState();
    unlocked.failGet = false;
    unlocked.delayMs = 15;
    writeFileSync(statePath, JSON.stringify(unlocked), 'utf8');

    await new Promise((r) => setTimeout(r, 220));
    const callsBeforeRecovery = readState().getCalls;
    assert.equal(vault.getApiKey('openai'), null);
    await vault.refreshAsync();
    assert.equal(readState().getCalls, callsBeforeRecovery + 1);
    assert.equal(vault.getApiKey('openai'), 'sk-openai-warmup-recovered-1111');
    assert.equal(vault.getOAuth('codex')?.accessToken, 'codex-warmup-recovered-2222');

    // 5. Once loaded, subsequent reads serve purely from memory
    const callsAfterRecovery = readState().getCalls;
    assert.equal(vault.getApiKey('openai'), 'sk-openai-warmup-recovered-1111');
    assert.equal(vault.getOAuth('codex')?.accessToken, 'codex-warmup-recovered-2222');
    assert.equal(readState().getCalls, callsAfterRecovery);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('ProviderSecretVault.ensureLoadedAsync loads both vaults in parallel, enforces timeout budget, and respects failure backoff', async () => {
  const root = mkdtempSync(join(tmpdir(), 'hi0-provider-ensure-loaded-'));
  const helperPath = join(root, 'dual-account-helper.mjs');
  const statePath = join(root, 'state.json');
  const countPath = join(root, 'count.log');

  const geminiSecret = 'AIzaSyParallelEnsureLoadedGemini123';
  const openaiSecret = 'sk-openai-parallel-ensure-loaded-456';
  const providerPayload = JSON.stringify({
    apiKeys: { openai: openaiSecret },
    oauth: {},
  });

  writeFileSync(
    statePath,
    JSON.stringify({ mode: 'ok', delayMs: 100, geminiSecret, providerPayload }),
    'utf8',
  );
  writeFileSync(
    helperPath,
    `#!/usr/bin/env node
import { readFileSync, appendFileSync } from 'node:fs';
const state = JSON.parse(readFileSync(${JSON.stringify(statePath)}, 'utf8'));
const action = process.argv[3];
const account = process.argv[4];
if (action === 'get') {
  appendFileSync(${JSON.stringify(countPath)}, account + '\\n');
  setTimeout(() => {
    if (state.mode === 'hang') {
      setTimeout(() => process.exit(0), 10_000);
      return;
    }
    if (state.mode === 'fail') {
      process.exit(1);
    }
    if (account === 'gemini-api-key') {
      process.stdout.write(state.geminiSecret);
      process.exit(0);
    }
    if (account === 'provider-secrets-v1') {
      process.stdout.write(state.providerPayload);
      process.exit(0);
    }
    process.exit(2);
  }, state.delayMs || 0);
} else {
  process.exit(0);
}
`,
    'utf8',
  );
  chmodSync(helperPath, 0o755);

  const readCounts = () => {
    try {
      const lines = readFileSync(countPath, 'utf8').trim().split('\n').filter(Boolean);
      return {
        total: lines.length,
        gemini: lines.filter((l) => l === 'gemini-api-key').length,
        provider: lines.filter((l) => l === 'provider-secrets-v1').length,
      };
    } catch {
      return { total: 0, gemini: 0, provider: 0 };
    }
  };

  const unhandledRejections: unknown[] = [];
  const onUnhandledRejection = (reason: unknown) => {
    unhandledRejections.push(reason);
  };
  process.on('unhandledRejection', onUnhandledRejection);

  try {
    // 1. Parallel warmup + ensureLoadedAsync loads both vaults concurrently and deduplicates spawns
    const geminiVault = new GeminiKeyVault({
      baseDataDir: join(root, 'data1'),
      nativeHelperPath: helperPath,
      nativeBackend: 'macos-keychain',
      nativeHelperTimeoutMs: 2_000,
    });
    const providerVault = new ProviderSecretVault({
      baseDataDir: join(root, 'data1'),
      geminiKeyVault: geminiVault,
      nativeHelperPath: helperPath,
      nativeBackend: 'macos-keychain',
      nativeHelperTimeoutMs: 2_000,
    });

    const w1 = geminiVault.warmupAsync();
    const w2 = providerVault.warmupAsync();
    const [r1, r2] = await Promise.all([
      providerVault.ensureLoadedAsync(1_500),
      providerVault.ensureLoadedAsync(1_500),
    ]);
    await Promise.all([w1, w2]);

    assert.equal(r1, true);
    assert.equal(r2, true);
    assert.equal(providerVault.isLoaded(), true);
    assert.equal(providerVault.getApiKey('gemini'), geminiSecret);
    assert.equal(providerVault.getApiKey('openai'), openaiSecret);
    assert.deepEqual(readCounts(), { total: 2, gemini: 1, provider: 1 });

    // 2. Hanging helper resolves false within bounded timeout without unhandled rejection
    writeFileSync(countPath, '');
    writeFileSync(
      statePath,
      JSON.stringify({ mode: 'hang', delayMs: 0, geminiSecret, providerPayload }),
      'utf8',
    );
    const hangingGemini = new GeminiKeyVault({
      baseDataDir: join(root, 'data2'),
      nativeHelperPath: helperPath,
      nativeBackend: 'macos-keychain',
      nativeHelperTimeoutMs: 400,
    });
    const hangingProvider = new ProviderSecretVault({
      baseDataDir: join(root, 'data2'),
      geminiKeyVault: hangingGemini,
      nativeHelperPath: helperPath,
      nativeBackend: 'macos-keychain',
      nativeHelperTimeoutMs: 400,
    });

    const start = performance.now();
    const timedOut = await hangingProvider.ensureLoadedAsync(80);
    const elapsed = performance.now() - start;
    assert.equal(timedOut, false);
    assert.ok(elapsed < 350, `expected bounded timeout (<350ms), got ${Math.round(elapsed)}ms`);
    assert.equal(hangingProvider.isLoaded(), false);
    await new Promise((r) => setTimeout(r, 450));
    assert.equal(unhandledRejections.length, 0);

    // 3. Failure backoff is respected by ensureLoadedAsync and recovers after backoff expiry
    writeFileSync(countPath, '');
    writeFileSync(
      statePath,
      JSON.stringify({ mode: 'fail', delayMs: 10, geminiSecret, providerPayload }),
      'utf8',
    );
    const backoffGemini = new GeminiKeyVault({
      baseDataDir: join(root, 'data3'),
      nativeHelperPath: helperPath,
      nativeBackend: 'macos-keychain',
      nativeHelperTimeoutMs: 1_000,
      failureBackoffBaseMs: 80,
      failureBackoffMaxMs: 200,
    });
    const backoffProvider = new ProviderSecretVault({
      baseDataDir: join(root, 'data3'),
      geminiKeyVault: backoffGemini,
      nativeHelperPath: helperPath,
      nativeBackend: 'macos-keychain',
      nativeHelperTimeoutMs: 1_000,
      failureBackoffBaseMs: 80,
      failureBackoffMaxMs: 200,
    });

    assert.equal(await backoffProvider.ensureLoadedAsync(500), false);
    assert.deepEqual(readCounts(), { total: 2, gemini: 1, provider: 1 });

    // Inside backoff window -> returns false with zero extra helper spawns
    assert.equal(await backoffProvider.ensureLoadedAsync(500), false);
    assert.equal(await backoffProvider.ensureLoadedAsync(500), false);
    assert.deepEqual(readCounts(), { total: 2, gemini: 1, provider: 1 });

    // After backoff expiry + recovery -> resolves true and loads both vaults
    writeFileSync(
      statePath,
      JSON.stringify({ mode: 'ok', delayMs: 15, geminiSecret, providerPayload }),
      'utf8',
    );
    await new Promise((r) => setTimeout(r, 100));
    assert.equal(await backoffProvider.ensureLoadedAsync(500), true);
    assert.equal(backoffProvider.getApiKey('gemini'), geminiSecret);
    assert.equal(backoffProvider.getApiKey('openai'), openaiSecret);
    assert.deepEqual(readCounts(), { total: 4, gemini: 2, provider: 2 });
  } finally {
    process.off('unhandledRejection', onUnhandledRejection);
    rmSync(root, { recursive: true, force: true });
  }
});

test('GET /api/managed/status, /api/managed/providers, and /api/managed/providers/profiles await in-flight vault warmup on Hub startup', async () => {
  const root = mkdtempSync(join(tmpdir(), 'hi0-managed-startup-warmup-'));
  const dataDir = join(root, 'data');
  const workspaceDir = join(root, 'workspace');
  const helperPath = join(root, 'delayed-provider-helper.mjs');
  const statePath = join(root, 'helper-state.json');
  const sessionToken = 'd'.repeat(48);
  const savedGeminiKey = 'AIzaSyManagedWarmupGeminiKey123456';
  const savedOpenaiKey = 'sk-openai-managed-warmup-key-7890';

  writeFileSync(statePath, JSON.stringify({ delayMs: 0, store: {} }), 'utf8');
  writeFileSync(
    helperPath,
    `#!/usr/bin/env node
import { readFileSync, writeFileSync } from 'node:fs';
const statePath = ${JSON.stringify(statePath)};
const state = JSON.parse(readFileSync(statePath, 'utf8'));
const action = process.argv[3];
const account = process.argv[4];
if (action === 'get') {
  setTimeout(() => {
    if (state.store[account]) {
      process.stdout.write(state.store[account]);
      process.exit(0);
    }
    process.exit(2);
  }, state.delayMs || 0);
} else if (action === 'set') {
  state.store[account] = readFileSync(0, 'utf8').trim();
  writeFileSync(statePath, JSON.stringify(state));
  process.exit(0);
} else {
  process.exit(0);
}
`,
    'utf8',
  );
  chmodSync(helperPath, 0o755);

  const headers = {
    authorization: `Bearer ${sessionToken}`,
    'content-type': 'application/json',
  };

  // 1. Seed returning-user Gemini + OpenAI keys via Hub API, then shut down Hub
  const seedHub = await createHubServer({
    port: 0,
    baseDataDir: dataDir,
    workspaceDir,
    sessionToken,
    geminiKeyVaultOptions: {
      nativeHelperPath: helperPath,
      nativeBackend: 'macos-keychain',
      nativeHelperTimeoutMs: 2_000,
    },
  });
  try {
    const geminiSave = await fetch(`${seedHub.url}/api/gemini/key`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ apiKey: savedGeminiKey, validate: false, setActive: true }),
    });
    assert.equal(geminiSave.status, 200);
    const openaiSave = await fetch(`${seedHub.url}/api/managed/providers/config`, {
      method: 'PUT',
      headers,
      body: JSON.stringify({ provider: 'openai', apiKey: savedOpenaiKey, setActive: false }),
    });
    assert.equal(openaiSave.status, 200);
  } finally {
    await seedHub.close();
  }

  // 2. Enable native helper startup delay and restart Hub
  const seededState = JSON.parse(readFileSync(statePath, 'utf8')) as {
    delayMs: number;
    store: Record<string, string>;
  };
  seededState.delayMs = 120;
  writeFileSync(statePath, JSON.stringify(seededState), 'utf8');

  const hub = await createHubServer({
    port: 0,
    baseDataDir: dataDir,
    workspaceDir,
    sessionToken,
    geminiKeyVaultOptions: {
      nativeHelperPath: helperPath,
      nativeBackend: 'macos-keychain',
      nativeHelperTimeoutMs: 2_000,
    },
  });

  try {
    const [statusRes, providersRes, profilesRes] = await Promise.all([
      fetch(`${hub.url}/api/managed/status`, { headers }),
      fetch(`${hub.url}/api/managed/providers`, { headers }),
      fetch(`${hub.url}/api/managed/providers/profiles`, { headers }),
    ]);

    assert.equal(statusRes.status, 200);
    const statusJson = (await statusRes.json()) as { configured?: boolean };
    assert.equal(statusJson.configured, true);

    assert.equal(providersRes.status, 200);
    const providersText = await providersRes.text();
    assert.equal(providersText.includes(savedGeminiKey), false);
    assert.equal(providersText.includes(savedOpenaiKey), false);
    const providersJson = JSON.parse(providersText) as {
      configured?: boolean;
      config?: {
        configuredProviders?: Record<string, { hasApiKey?: boolean }>;
      };
    };
    assert.equal(providersJson.configured, true);
    assert.equal(providersJson.config?.configuredProviders?.gemini?.hasApiKey, true);
    assert.equal(providersJson.config?.configuredProviders?.openai?.hasApiKey, true);

    assert.equal(profilesRes.status, 200);
    const profilesText = await profilesRes.text();
    assert.equal(profilesText.includes(savedGeminiKey), false);
    assert.equal(profilesText.includes(savedOpenaiKey), false);
    const profilesJson = JSON.parse(profilesText) as {
      ok?: boolean;
      configured?: boolean;
      config?: {
        configuredProviders?: Record<string, { hasApiKey?: boolean }>;
      };
    };
    assert.equal(profilesJson.ok, true);
    assert.equal(profilesJson.configured, true);
    assert.equal(profilesJson.config?.configuredProviders?.gemini?.hasApiKey, true);
    assert.equal(profilesJson.config?.configuredProviders?.openai?.hasApiKey, true);
  } finally {
    await hub.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test('Live Voice WebSocket waits for ensureVaultReady during warmup instead of closing with gemini_api_key_required (4400)', async () => {
  const root = mkdtempSync(join(tmpdir(), 'hi0-live-ws-vault-warmup-'));
  const helperPath = join(root, 'delayed-live-helper.mjs');
  const savedGeminiKey = 'AIzaSyLiveWsWarmupGeminiKey9876543';

  writeFileSync(
    helperPath,
    `#!/usr/bin/env node
const action = process.argv[3];
const account = process.argv[4];
if (action === 'get') {
  setTimeout(() => {
    if (account === 'gemini-api-key') {
      process.stdout.write(${JSON.stringify(savedGeminiKey)});
      process.exit(0);
    }
    process.exit(2);
  }, 120);
} else {
  process.exit(0);
}
`,
    'utf8',
  );
  chmodSync(helperPath, 0o755);

  const upstreamHttp = createServer();
  const upstreamWss = new WebSocketServer({ server: upstreamHttp });
  let upstreamConnected = false;
  upstreamWss.on('connection', (sock) => {
    upstreamConnected = true;
    sock.on('message', (raw) => {
      const parsed = JSON.parse(String(raw)) as { event_type?: string };
      if (parsed.event_type === 'interaction.create') {
        sock.send(
          JSON.stringify({
            interaction_id: 'v1_vault_warmup_01',
            event_type: 'interaction.created',
          }),
        );
      }
    });
  });
  await new Promise<void>((resolve) => upstreamHttp.listen(0, '127.0.0.1', () => resolve()));
  const upstreamPort = (upstreamHttp.address() as AddressInfo).port;

  const geminiVault = new GeminiKeyVault({
    baseDataDir: join(root, 'data'),
    nativeHelperPath: helperPath,
    nativeBackend: 'macos-keychain',
    nativeHelperTimeoutMs: 2_000,
  });
  const providerVault = new ProviderSecretVault({
    baseDataDir: join(root, 'data'),
    geminiKeyVault: geminiVault,
    nativeHelperPath: helperPath,
    nativeBackend: 'macos-keychain',
    nativeHelperTimeoutMs: 2_000,
  });

  // Start non-blocking warmup just like createHubServer does
  void geminiVault.warmupAsync();
  void providerVault.warmupAsync();

  let resolvedKeyDuringWs: string | null = null;
  const testHttp = createServer();
  await new Promise<void>((resolve) => testHttp.listen(0, '127.0.0.1', () => resolve()));
  const livePort = (testHttp.address() as AddressInfo).port;

  const liveCtrl = createManagedLiveWebSocketController({
    host: {
      listSessions: () => ({ sessions: [], activeSessionId: null }),
      getSession: () => null,
      createSession: () => ({ id: 'live-warmup-sess' }),
      resolveLiveVoiceCredentials: () => {
        const key = providerVault.getApiKey('gemini');
        resolvedKeyDuringWs = key;
        if (!key) return null;
        return {
          provider: 'gemini',
          apiKey: key,
          model: 'gemini-live-duplex-1',
          baseUrl: `http://127.0.0.1:${upstreamPort}/v1beta`,
        };
      },
      subscribeEvents: () => () => undefined,
    } as never,
    getServerPort: () => livePort,
    authenticateRequest: () => ({ kind: 'session', canControl: true }),
    ensureVaultReady: () => providerVault.ensureLoadedAsync(),
  });

  testHttp.on('upgrade', (req, socket, head) => {
    const u = new URL(req.url ?? '/', `http://127.0.0.1:${livePort}`);
    liveCtrl.handleUpgrade(req, socket, head, u);
  });

  let clientWs: WebSocket | null = null;
  try {
    clientWs = new WebSocket(`ws://127.0.0.1:${livePort}/api/managed/live`, {
      headers: { Origin: `http://127.0.0.1:${livePort}` },
    });

    const outcome = await new Promise<{ type: string; code?: string; closeCode?: number }>(
      (resolve, reject) => {
        const timer = setTimeout(() => reject(new Error('Timed out waiting for live.ready')), 4_000);
        clientWs!.on('message', (raw) => {
          const msg = JSON.parse(String(raw)) as { type?: string; code?: string };
          if (msg.type === 'live.ready' || msg.type === 'live.error') {
            clearTimeout(timer);
            resolve({ type: msg.type, code: msg.code });
          }
        });
        clientWs!.once('close', (closeCode) => {
          clearTimeout(timer);
          resolve({ type: 'closed', closeCode });
        });
        clientWs!.once('error', (err) => {
          clearTimeout(timer);
          reject(err);
        });
      },
    );

    assert.equal(outcome.type, 'live.ready', `expected live.ready, got ${JSON.stringify(outcome)}`);
    assert.equal(resolvedKeyDuringWs, savedGeminiKey);
    assert.equal(upstreamConnected, true);
  } finally {
    if (clientWs && clientWs.readyState === WebSocket.OPEN) {
      clientWs.close();
    }
    await liveCtrl.close();
    await new Promise<void>((resolve) => testHttp.close(() => resolve()));
    await new Promise<void>((resolve) => upstreamWss.close(() => resolve()));
    await new Promise<void>((resolve) => upstreamHttp.close(() => resolve()));
    rmSync(root, { recursive: true, force: true });
  }
});

test('Live Voice WebSocket emits gemini_api_key_required and closes with 4400 when no Gemini API key is configured', async () => {
  const testHttp = createServer();
  await new Promise<void>((resolve) => testHttp.listen(0, '127.0.0.1', () => resolve()));
  const livePort = (testHttp.address() as AddressInfo).port;

  const liveCtrl = createManagedLiveWebSocketController({
    host: {
      listSessions: () => ({ sessions: [], activeSessionId: null }),
      getSession: () => null,
      createSession: () => ({ id: 'live-missing-key-sess' }),
      resolveLiveVoiceCredentials: () => null,
      subscribeEvents: () => () => undefined,
    } as never,
    getServerPort: () => livePort,
    authenticateRequest: () => ({ kind: 'session', canControl: true }),
  });

  testHttp.on('upgrade', (req, socket, head) => {
    const u = new URL(req.url ?? '/', `http://127.0.0.1:${livePort}`);
    liveCtrl.handleUpgrade(req, socket, head, u);
  });

  let clientWs: WebSocket | null = null;
  try {
    clientWs = new WebSocket(`ws://127.0.0.1:${livePort}/api/managed/live`, {
      headers: { Origin: `http://127.0.0.1:${livePort}` },
    });

    const frames: Array<{ type?: string; code?: string; error?: string }> = [];
    const closeInfo = await new Promise<{ code: number; reason: string }>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('Timed out waiting for 4400 close')), 4_000);
      clientWs!.on('message', (raw) => {
        frames.push(JSON.parse(String(raw)) as { type?: string; code?: string; error?: string });
      });
      clientWs!.once('close', (code, reasonBuf) => {
        clearTimeout(timer);
        resolve({ code, reason: reasonBuf.toString('utf8') });
      });
      clientWs!.once('error', (err) => {
        clearTimeout(timer);
        reject(err);
      });
    });

    assert.equal(closeInfo.code, 4400);
    const errFrame = frames.find((f) => f.type === 'live.error');
    assert.ok(errFrame, `expected live.error frame, got ${JSON.stringify(frames)}`);
    assert.equal(errFrame.code, 'gemini_api_key_required');
  } finally {
    if (clientWs && clientWs.readyState === WebSocket.OPEN) {
      clientWs.close();
    }
    await liveCtrl.close();
    await new Promise<void>((resolve) => testHttp.close(() => resolve()));
  }
});

test('ProviderSecretVault catches windows-dpapi backoff retry rejections, advances backoff, and skips stale backoff after concurrent write', async () => {
  const root = mkdtempSync(join(tmpdir(), 'hi0-provider-dpapi-retry-'));
  const dataDir = join(root, 'data');
  const helperPath = join(root, 'dpapi-retry-helper.mjs');
  const statePath = join(root, 'state.json');
  const countPath = join(root, 'count.log');

  // Seed legacy encrypted envelope and replace master key with a DPAPI-sealed marker
  const seedVault = new ProviderSecretVault({ baseDataDir: dataDir });
  seedVault.setApiKey('openai', 'sk-legacy-dpapi-retry-secret-12345');
  writeFileSync(
    join(dataDir, 'vault', 'provider-secrets.master.key'),
    'hi0-dpapi-v1:AAAA\n',
    'utf8',
  );

  writeFileSync(statePath, JSON.stringify({ mode: 'fail', delayMs: 0 }), 'utf8');
  writeFileSync(
    helperPath,
    `#!/usr/bin/env node
import { appendFileSync, readFileSync } from 'node:fs';
const state = JSON.parse(readFileSync(${JSON.stringify(statePath)}, 'utf8'));
const action = process.argv[3];
if (action === 'get') {
  appendFileSync(${JSON.stringify(countPath)}, 'get\\n');
  setTimeout(() => {
    if (state.mode === 'not-found') process.exit(2);
    if (state.mode === 'found') {
      process.stdout.write(JSON.stringify({ apiKeys: { openai: state.secret }, oauth: {} }));
      process.exit(0);
    }
    process.exit(1);
  }, state.delayMs || 0);
} else if (action === 'set') {
  readFileSync(0, 'utf8');
  process.exit(0);
} else {
  process.exit(0);
}
`,
    'utf8',
  );
  chmodSync(helperPath, 0o755);

  const readCount = (): number => {
    try {
      return readFileSync(countPath, 'utf8').trim().split('\n').filter(Boolean).length;
    } catch {
      return 0;
    }
  };

  const failingVaultProtection = {
    platform: 'win32' as const,
    env: { SystemRoot: 'C:\\Windows' },
    execFile: ((
      file: string,
      _args: unknown,
      _opts: unknown,
      cb: (err: Error | null, stdout: string, stderr: string) => void,
    ) => {
      const stdout = String(file).toLowerCase().includes('whoami')
        ? 'hi0-user\tS-1-5-21-1-2-3'
        : '';
      cb(null, stdout, '');
    }) as never,
    dpapiUnprotect: () => {
      throw new Error('CryptUnprotectData failed (error 13)');
    },
  };

  const unhandled: unknown[] = [];
  const onUnhandled = (err: unknown) => {
    unhandled.push(err);
  };
  process.on('unhandledRejection', onUnhandled);

  try {
    const vault = new ProviderSecretVault({
      baseDataDir: dataDir,
      nativeHelperPath: helperPath,
      nativeBackend: 'windows-dpapi',
      failureBackoffBaseMs: 60,
      failureBackoffMaxMs: 240,
      vaultProtection: failingVaultProtection,
    });

    // 1. Initial transient failure arms first backoff window (60ms)
    assert.equal(vault.getApiKey('openai'), null);
    assert.equal(vault.isLoaded(), false);
    assert.equal(readCount(), 1);

    // 2. After backoff expires, helper returns not-found (exit 2) and dpapiUnprotect throws
    //    WindowsVaultProtectionError inside readFromEnvelopeAsync().
    writeFileSync(statePath, JSON.stringify({ mode: 'not-found', delayMs: 0 }), 'utf8');
    await new Promise((r) => setTimeout(r, 80));
    assert.equal(vault.getApiKey('openai'), null);

    for (let i = 0; i < 40 && readCount() < 2; i++) {
      await new Promise((r) => setTimeout(r, 10));
    }
    await new Promise((r) => setTimeout(r, 30));

    assert.equal(unhandled.length, 0, 'retry rejection must be caught without unhandledRejection');
    assert.equal(vault.isLoaded(), false, 'vault must remain unloaded after retry failure');
    assert.equal(readCount(), 2);

    // 3. Immediate retries must be suppressed because backoff advanced to 120ms
    for (let i = 0; i < 5; i++) {
      assert.equal(vault.getApiKey('openai'), null);
    }
    assert.equal(readCount(), 2, 'immediate retries must be suppressed until next backoff window');

    // 4. After second backoff window expires (120ms), retry runs again and still advances backoff
    await new Promise((r) => setTimeout(r, 130));
    assert.equal(vault.getApiKey('openai'), null);
    for (let i = 0; i < 40 && readCount() < 3; i++) {
      await new Promise((r) => setTimeout(r, 10));
    }
    await new Promise((r) => setTimeout(r, 30));
    assert.equal(unhandled.length, 0);
    assert.equal(vault.isLoaded(), false);
    assert.equal(readCount(), 3);
    assert.equal(vault.getApiKey('openai'), null);
    assert.equal(readCount(), 3, 'third failure must suppress immediate retries with 240ms backoff');

    // 5. Concurrent mutation incrementing stateGeneration while retry is in flight skips stale backoff
    const raceDir = join(root, 'race-data');
    const raceSeed = new ProviderSecretVault({ baseDataDir: raceDir });
    raceSeed.setApiKey('openai', 'sk-legacy-race-secret-12345');
    writeFileSync(
      join(raceDir, 'vault', 'provider-secrets.master.key'),
      'hi0-dpapi-v1:AAAA\n',
      'utf8',
    );
    writeFileSync(statePath, JSON.stringify({ mode: 'fail', delayMs: 0 }), 'utf8');
    const raceVault = new ProviderSecretVault({
      baseDataDir: raceDir,
      nativeHelperPath: helperPath,
      nativeBackend: 'windows-dpapi',
      failureBackoffBaseMs: 40,
      failureBackoffMaxMs: 200,
      vaultProtection: failingVaultProtection,
    });
    assert.equal(raceVault.getApiKey('openai'), null);
    assert.equal(raceVault.isLoaded(), false);

    // Trigger slow failing retry, then mutate via setApiKey (requires helper returning found/not-found for sync read)
    writeFileSync(statePath, JSON.stringify({ mode: 'not-found', delayMs: 80 }), 'utf8');
    await new Promise((r) => setTimeout(r, 55));
    assert.equal(raceVault.getApiKey('openai'), null);

    // Switch helper to fast found for the synchronous mutation read while background retry is still in flight
    writeFileSync(
      statePath,
      JSON.stringify({ mode: 'found', delayMs: 0, secret: 'sk-existing-before-write' }),
      'utf8',
    );
    raceVault.setApiKey('openai', 'sk-written-during-retry-9999');
    assert.equal(raceVault.isLoaded(), true);
    assert.equal(raceVault.getApiKey('openai'), 'sk-written-during-retry-9999');

    // Wait for the stale background retry to reject and verify no unhandledRejection or state corruption
    await new Promise((r) => setTimeout(r, 120));
    assert.equal(unhandled.length, 0);
    assert.equal(raceVault.isLoaded(), true);
    assert.equal(raceVault.getApiKey('openai'), 'sk-written-during-retry-9999');
  } finally {
    process.off('unhandledRejection', onUnhandled);
    rmSync(root, { recursive: true, force: true });
  }
});

