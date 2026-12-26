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
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { ManagedSessionStore } from '@hi0/managed-agent';
import { GeminiKeyVault } from '../src/gemini-key-vault.js';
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

test('Hub startup awaits bounded vault warmup so first GET /api/gemini/key and GET /api/status report configured and migrate legacy plaintext rows', async () => {
  const root = mkdtempSync(join(tmpdir(), 'hi0-hub-warmup-ready-'));
  const dataDir = join(root, 'data');
  const workspaceDir = join(root, 'workspace');
  const helperPath = join(root, 'delayed-vault-helper.mjs');
  const statePath = join(root, 'helper-state.json');

  const geminiKey = 'AIzaSyDelayedWarmupKey1234567890abcd';
  const legacyOpenAiKey = 'sk-openai-legacy-startup-migration-9999';

  // Seed SQLite with a legacy plaintext OpenAI row so we verify migration runs on startup once warmed up
  const sqlitePath = join(dataDir, 'managed-agent', 'managed-agent.sqlite');
  const seedStore = new ManagedSessionStore({ dbPath: sqlitePath });
  try {
    seedStore.updateProviderConfig({
      provider: 'openai',
      apiKey: legacyOpenAiKey,
      activeProvider: 'openai',
    });
  } finally {
    seedStore.close();
  }

  writeFileSync(
    statePath,
    JSON.stringify({
      delayMs: 120,
      accounts: {
        'gemini-api-key': geminiKey,
      },
    }),
    'utf8',
  );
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
    const val = state.accounts?.[account];
    if (!val) process.exit(2);
    process.stdout.write(val);
    process.exit(0);
  }, state.delayMs || 0);
} else if (action === 'set') {
  state.accounts = state.accounts || {};
  state.accounts[account] = readFileSync(0, 'utf8').trim();
  writeFileSync(statePath, JSON.stringify(state));
  process.exit(0);
} else if (action === 'delete') {
  if (state.accounts) delete state.accounts[account];
  writeFileSync(statePath, JSON.stringify(state));
  process.exit(0);
} else {
  process.exit(1);
}
`,
    'utf8',
  );
  chmodSync(helperPath, 0o755);

  const hub = await createHubServer({
    baseDataDir: dataDir,
    workspaceDir,
    port: 0,
    hostBrowser: null,
    geminiKeyVaultOptions: {
      nativeHelperPath: helperPath,
      nativeBackend: 'macos-keychain',
      nativeHelperTimeoutMs: 2_000,
    },
  });

  try {
    const headers = { 'X-Hi0-Session-Token': hub.sessionToken };
    const [geminiRes, statusRes] = await Promise.all([
      fetch(`${hub.url}/api/gemini/key`, { headers }),
      fetch(`${hub.url}/api/status`, { headers }),
    ]);
    assert.equal(geminiRes.status, 200);
    assert.equal(statusRes.status, 200);

    const geminiJson = (await geminiRes.json()) as {
      ok: boolean;
      configured: boolean;
      storageBackend: string;
    };
    const statusJson = (await statusRes.json()) as {
      ok: boolean;
      agentConfigured: boolean;
    };

    assert.equal(geminiJson.ok, true);
    assert.equal(geminiJson.configured, true);
    assert.equal(geminiJson.storageBackend, 'macos-keychain');
    assert.equal(statusJson.ok, true);
    assert.equal(statusJson.agentConfigured, true);

    // Verify legacy plaintext OpenAI key was migrated into native helper and scrubbed from SQLite
    const rawDb = new DatabaseSync(sqlitePath, { readOnly: true });
    try {
      const row = rawDb
        .prepare("SELECT api_key FROM provider_credentials WHERE provider_id = 'openai'")
        .get() as { api_key: string | null } | undefined;
      assert.equal(row?.api_key, null);
    } finally {
      rawDb.close();
    }
    const persisted = JSON.parse(readFileSync(statePath, 'utf8')) as {
      accounts: Record<string, string>;
    };
    assert.ok(persisted.accounts['provider-secrets-v1']);
    assert.equal(
      JSON.parse(persisted.accounts['provider-secrets-v1']!).apiKeys.openai,
      legacyOpenAiKey,
    );
  } finally {
    await hub.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test('Hub startup bounds warmup wait on locked/hung keychain, preserves backoff, and runs deferred migration when unlocked', async () => {
  const root = mkdtempSync(join(tmpdir(), 'hi0-hub-warmup-degraded-'));
  const dataDir = join(root, 'data');
  const workspaceDir = join(root, 'workspace');
  const helperPath = join(root, 'switchable-hub-helper.mjs');
  const statePath = join(root, 'helper-state.json');
  const callsLogPath = join(root, 'helper-get-calls.log');

  const geminiKey = 'AIzaSyUnlockedLaterKey1234567890abcd';
  const legacyOpenAiKey = 'sk-openai-legacy-unlocked-later-7777';

  // Seed legacy plaintext row in SQLite
  const sqlitePath = join(dataDir, 'managed-agent', 'managed-agent.sqlite');
  const seedStore = new ManagedSessionStore({ dbPath: sqlitePath });
  try {
    seedStore.updateProviderConfig({
      provider: 'openai',
      apiKey: legacyOpenAiKey,
      activeProvider: 'openai',
    });
  } finally {
    seedStore.close();
  }

  writeFileSync(
    statePath,
    JSON.stringify({
      failGet: true,
      delayMs: 30,
      accounts: {
        'gemini-api-key': geminiKey,
      },
    }),
    'utf8',
  );
  writeFileSync(callsLogPath, '', 'utf8');
  writeFileSync(
    helperPath,
    `#!/usr/bin/env node
import { appendFileSync, readFileSync, writeFileSync } from 'node:fs';
const statePath = ${JSON.stringify(statePath)};
const callsLogPath = ${JSON.stringify(callsLogPath)};
const state = JSON.parse(readFileSync(statePath, 'utf8'));
const action = process.argv[3];
const account = process.argv[4];
if (action === 'get') {
  appendFileSync(callsLogPath, account + '\\n');
  setTimeout(() => {
    if (state.failGet) process.exit(1);
    const val = state.accounts?.[account];
    if (!val) process.exit(2);
    process.stdout.write(val);
    process.exit(0);
  }, state.delayMs || 0);
} else if (action === 'set') {
  state.accounts = state.accounts || {};
  state.accounts[account] = readFileSync(0, 'utf8').trim();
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
      accounts: Record<string, string>;
    };
  const readGetCalls = () =>
    readFileSync(callsLogPath, 'utf8')
      .split('\n')
      .filter((line) => line.trim().length > 0);

  const bootStartedAt = performance.now();
  const hub = await createHubServer({
    baseDataDir: dataDir,
    workspaceDir,
    port: 0,
    hostBrowser: null,
    vaultWarmupTimeoutMs: 150,
    geminiKeyVaultOptions: {
      nativeHelperPath: helperPath,
      nativeBackend: 'macos-keychain',
      nativeHelperTimeoutMs: 2_000,
      failureBackoffBaseMs: 1_000,
      failureBackoffMaxMs: 2_000,
    },
  });
  const bootElapsedMs = performance.now() - bootStartedAt;

  try {
    assert.ok(bootElapsedMs < 1_500, `Expected bounded degraded startup, took ${bootElapsedMs}ms`);
    const headers = { 'X-Hi0-Session-Token': hub.sessionToken };

    // Await completion of any still-in-flight startup warmup before snapshotting call count
    const firstStatusRes = await fetch(`${hub.url}/api/status`, { headers });
    assert.equal(firstStatusRes.status, 200);
    const callsAfterWarmup = readGetCalls();
    assert.equal(
      callsAfterWarmup.length,
      2,
      `Expected exactly 2 startup warmup helper calls (gemini + provider), got ${JSON.stringify(callsAfterWarmup)}`,
    );

    // Inside failure backoff window: repeated GET /api/gemini/key must not spawn extra helper calls
    for (let i = 0; i < 4; i++) {
      const res = await fetch(`${hub.url}/api/gemini/key`, { headers });
      assert.equal(res.status, 200);
      const body = (await res.json()) as { configured: boolean };
      assert.equal(body.configured, false);
    }
    assert.equal(
      readGetCalls().length,
      callsAfterWarmup.length,
      'GET /api/gemini/key inside backoff window must not spawn native helper',
    );

    // Legacy plaintext row is still intact while vault is locked
    const beforeUnlockDb = new DatabaseSync(sqlitePath, {
      readOnly: true,
    });
    try {
      const row = beforeUnlockDb
        .prepare("SELECT api_key FROM provider_credentials WHERE provider_id = 'openai'")
        .get() as { api_key: string | null } | undefined;
      assert.equal(row?.api_key, legacyOpenAiKey);
    } finally {
      beforeUnlockDb.close();
    }

    // Unlock native keychain and wait for backoff expiry
    const unlocked = readState();
    unlocked.failGet = false;
    unlocked.delayMs = 20;
    writeFileSync(statePath, JSON.stringify(unlocked), 'utf8');
    await new Promise((r) => setTimeout(r, 1_080));

    // Next GET /api/status awaits post-backoff refreshAsync(), reports configured, and triggers deferred migration!
    const statusRes = await fetch(`${hub.url}/api/status`, { headers });
    assert.equal(statusRes.status, 200);
    const statusJson = (await statusRes.json()) as { agentConfigured: boolean };
    assert.equal(statusJson.agentConfigured, true);

    const geminiRes = await fetch(`${hub.url}/api/gemini/key`, { headers });
    assert.equal(geminiRes.status, 200);
    const geminiJson = (await geminiRes.json()) as { configured: boolean };
    assert.equal(geminiJson.configured, true);

    // Verify deferred migration scrubbed the legacy plaintext row from SQLite
    const afterUnlockDb = new DatabaseSync(sqlitePath, {
      readOnly: true,
    });
    try {
      const row = afterUnlockDb
        .prepare("SELECT api_key FROM provider_credentials WHERE provider_id = 'openai'")
        .get() as { api_key: string | null } | undefined;
      assert.equal(row?.api_key, null);
    } finally {
      afterUnlockDb.close();
    }
    const finalState = readState();
    assert.equal(
      JSON.parse(finalState.accounts['provider-secrets-v1']!).apiKeys.openai,
      legacyOpenAiKey,
    );
  } finally {
    await hub.close();
    rmSync(root, { recursive: true, force: true });
  }
});

