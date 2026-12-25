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
