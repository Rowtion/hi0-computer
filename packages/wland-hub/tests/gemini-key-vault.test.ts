import assert from 'node:assert/strict';
import { chmodSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { createHubServer, isAllowedViewerApiRoute } from '../src/server.js';
import {
  GeminiKeyVault,
  GeminiVaultError,
  validateGeminiApiKey,
} from '../src/gemini-key-vault.js';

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

test('validateGeminiApiKey classifies missing, invalid, quota, network, and valid responses without leaking the key', async () => {
  const sampleKey = 'AIzaSyTestSecretKey9876543210ABCDEF';

  const missing = await validateGeminiApiKey('   ');
  assert.equal(missing.ok, false);
  if (!missing.ok) {
    assert.equal(missing.code, 'MISSING_KEY');
    assert.equal(missing.status, 400);
  }

  const invalid = await validateGeminiApiKey(sampleKey, {
    fetchImpl: (async () =>
      new Response(JSON.stringify({ error: { status: 'INVALID_ARGUMENT', message: `API key not valid: ${sampleKey}` } }), {
        status: 400,
        headers: { 'Content-Type': 'application/json' },
      })) as typeof fetch,
  });
  assert.equal(invalid.ok, false);
  if (!invalid.ok) {
    assert.equal(invalid.code, 'INVALID_KEY');
    assert.equal(invalid.status, 401);
    assert.equal(invalid.error.includes(sampleKey), false);
  }

  const quota = await validateGeminiApiKey(sampleKey, {
    fetchImpl: (async () =>
      new Response(JSON.stringify({ error: { status: 'RESOURCE_EXHAUSTED', message: 'Quota exceeded' } }), {
        status: 429,
        headers: { 'Content-Type': 'application/json' },
      })) as typeof fetch,
  });
  assert.equal(quota.ok, false);
  if (!quota.ok) {
    assert.equal(quota.code, 'QUOTA_EXCEEDED');
    assert.equal(quota.status, 429);
  }

  const netErr = await validateGeminiApiKey(sampleKey, {
    fetchImpl: (async () => {
      throw new Error('connect ECONNREFUSED 127.0.0.1');
    }) as typeof fetch,
  });
  assert.equal(netErr.ok, false);
  if (!netErr.ok) {
    assert.equal(netErr.code, 'NETWORK_ERROR');
    assert.equal(netErr.status, 502);
  }

  const valid = await validateGeminiApiKey(sampleKey, {
    fetchImpl: (async (_url, init) => {
      const headers = new Headers(init?.headers);
      assert.equal(headers.get('x-goog-api-key'), sampleKey);
      return new Response(
        JSON.stringify({
          models: [{ name: 'models/gemini-2.5-flash' }, { name: 'models/gemini-live-1' }],
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      );
    }) as typeof fetch,
  });
  assert.equal(valid.ok, true);
  if (valid.ok) {
    assert.equal(valid.modelsCount, 2);
  }
});

test('/api/gemini/key validates, stores without plaintext on disk, rotates, clears, and never leaks raw key', async () => {
  const root = mkdtempSync(join(tmpdir(), 'hi0-gemini-vault-test-'));
  const dataDir = join(root, 'data');
  const workspaceDir = join(root, 'workspace');
  const firstKey = 'AIzaSyFirstVaultedSecretKey1234567890';
  const rotatedKey = 'AIzaSyRotatedVaultedSecretKey0987654321';

  const mockFetch = (async (_url: string | URL | Request, init?: RequestInit) => {
    const headers = new Headers(init?.headers);
    const key = headers.get('x-goog-api-key') ?? '';
    if (key === firstKey || key === rotatedKey) {
      return new Response(JSON.stringify({ models: [{ name: 'models/gemini-live-1' }] }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    }
    if (key === 'AIzaSyQuotaLimitKey000000000000000') {
      return new Response(JSON.stringify({ error: { status: 'RESOURCE_EXHAUSTED' } }), {
        status: 429,
        headers: { 'Content-Type': 'application/json' },
      });
    }
    return new Response(JSON.stringify({ error: { message: 'API_KEY_INVALID' } }), {
      status: 400,
      headers: { 'Content-Type': 'application/json' },
    });
  }) as typeof fetch;

  const hub = await createHubServer({
    port: 0,
    baseDataDir: dataDir,
    workspaceDir,
    sessionToken: 'a'.repeat(48),
    geminiFetchImpl: mockFetch,
  });

  const authHeaders = {
    'x-hi0-session-token': 'a'.repeat(48),
    'Content-Type': 'application/json',
  };

  try {
    // 1. Initial GET status is unconfigured
    const initialRes = await fetch(`${hub.url}/api/gemini/key`, { headers: authHeaders });
    assert.equal(initialRes.status, 200);
    const initialJson = (await initialRes.json()) as Record<string, unknown>;
    assert.equal(initialJson.ok, true);
    assert.equal(initialJson.configured, false);
    assert.equal(initialJson.storageBackend, 'encrypted-vault');

    // 2. Invalid key returns 401 INVALID_KEY
    const badRes = await fetch(`${hub.url}/api/gemini/key`, {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({ apiKey: 'AIzaSyBadKey1234567890' }),
    });
    assert.equal(badRes.status, 401);
    const badJson = (await badRes.json()) as Record<string, unknown>;
    assert.equal(badJson.ok, false);
    assert.equal(badJson.code, 'INVALID_KEY');

    // 3. Quota error returns 429 QUOTA_EXCEEDED
    const quotaRes = await fetch(`${hub.url}/api/gemini/key`, {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({ apiKey: 'AIzaSyQuotaLimitKey000000000000000' }),
    });
    assert.equal(quotaRes.status, 429);
    const quotaJson = (await quotaRes.json()) as Record<string, unknown>;
    assert.equal(quotaJson.code, 'QUOTA_EXCEEDED');

    // 4. Valid key succeeds, returns maskedKey only (never raw key)
    const saveRes = await fetch(`${hub.url}/api/gemini/key`, {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({ apiKey: firstKey }),
    });
    assert.equal(saveRes.status, 200);
    const saveText = await saveRes.text();
    assert.equal(saveText.includes(firstKey), false, 'HTTP response must never contain raw Gemini API key');
    const saveJson = JSON.parse(saveText) as Record<string, unknown>;
    assert.equal(saveJson.ok, true);
    assert.equal(saveJson.verified, true);
    assert.equal(saveJson.configured, true);
    assert.equal(typeof saveJson.maskedKey, 'string');

    // 5. Inspect EVERY file in baseDataDir: ZERO plaintext Gemini API key on disk
    for (const filePath of collectAllFilesRecursive(dataDir)) {
      const content = readFileSync(filePath);
      assert.equal(
        content.includes(Buffer.from(firstKey, 'utf8')),
        false,
        `Plaintext Gemini API key must NEVER appear in ${filePath}`,
      );
    }

    // 6. Managed providers endpoint sees gemini as configured without leaking raw key
    const providersRes = await fetch(`${hub.url}/api/managed/providers`, { headers: authHeaders });
    assert.equal(providersRes.status, 200);
    const providersText = await providersRes.text();
    assert.equal(providersText.includes(firstKey), false);
    const providersJson = JSON.parse(providersText) as {
      config?: { configuredProviders?: { gemini?: { hasApiKey?: boolean } } };
    };
    assert.equal(providersJson.config?.configuredProviders?.gemini?.hasApiKey, true);

    // 7. Rotate key
    const rotateRes = await fetch(`${hub.url}/api/gemini/key`, {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({ apiKey: rotatedKey }),
    });
    assert.equal(rotateRes.status, 200);
    const rotateText = await rotateRes.text();
    assert.equal(rotateText.includes(rotatedKey), false);
    for (const filePath of collectAllFilesRecursive(dataDir)) {
      const content = readFileSync(filePath);
      assert.equal(content.includes(Buffer.from(rotatedKey, 'utf8')), false);
    }

    // 8. Clear key via DELETE /api/gemini/key
    const delRes = await fetch(`${hub.url}/api/gemini/key`, {
      method: 'DELETE',
      headers: authHeaders,
    });
    assert.equal(delRes.status, 200);
    const delJson = (await delRes.json()) as Record<string, unknown>;
    assert.equal(delJson.ok, true);
    assert.equal(delJson.configured, false);

    const afterDelRes = await fetch(`${hub.url}/api/gemini/key`, { headers: authHeaders });
    const afterDelJson = (await afterDelRes.json()) as Record<string, unknown>;
    assert.equal(afterDelJson.configured, false);
  } finally {
    await hub.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test('GeminiKeyVault native OS helper bridge passes secrets over stdin (never argv) and round-trips get/set/delete', () => {
  const root = mkdtempSync(join(tmpdir(), 'hi0-native-vault-helper-'));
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

  const secret = 'AIzaSyNativeKeychainBridgeSecret99999';
  try {
    const vault = new GeminiKeyVault({
      baseDataDir: join(root, 'data'),
      nativeHelperPath: helperPath,
      nativeBackend: 'macos-keychain',
    });
    assert.equal(vault.getStorageBackend(), 'macos-keychain');
    assert.equal(vault.getKey(), null);

    const status = vault.setKey(secret);
    assert.equal(status.configured, true);
    assert.equal(status.storageBackend, 'macos-keychain');
    assert.equal(vault.getKey(), secret);

    // Fresh vault instance reads back from native helper
    const vault2 = new GeminiKeyVault({
      baseDataDir: join(root, 'data'),
      nativeHelperPath: helperPath,
      nativeBackend: 'macos-keychain',
    });
    assert.equal(vault2.getKey(), secret);

    // Verify secret NEVER appeared in argv
    const argvLog = readFileSync(argvLogPath, 'utf8');
    assert.equal(argvLog.includes(secret), false, 'Secret must be passed via stdin, never argv');

    // Delete removes secret
    vault2.clearKey();
    const vault3 = new GeminiKeyVault({
      baseDataDir: join(root, 'data'),
      nativeHelperPath: helperPath,
      nativeBackend: 'macos-keychain',
    });
    assert.equal(vault3.getKey(), null);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('isAllowedViewerApiRoute denies GET, POST, and DELETE /api/gemini/key regardless of canControl', () => {
  for (const method of ['GET', 'POST', 'DELETE'] as const) {
    assert.equal(
      isAllowedViewerApiRoute(method, '/api/gemini/key', false),
      false,
      `viewerToken (canControl=false) must be denied on ${method} /api/gemini/key`,
    );
    assert.equal(
      isAllowedViewerApiRoute(method, '/api/gemini/key', true),
      false,
      `viewerToken (canControl=true) must be denied on ${method} /api/gemini/key`,
    );
  }
});

test('GeminiKeyVault leaves loaded unlatched on helper timeout or exit code 1 and recovers asynchronously after backoff', async () => {
  const root = mkdtempSync(join(tmpdir(), 'hi0-vault-transient-read-'));
  const helperPath = join(root, 'flaky-helper.mjs');
  const statePath = join(root, 'state.json');
  const secret = 'AIzaSyRecoveredAfterTransientFailure9876';

  writeFileSync(
    statePath,
    JSON.stringify({ mode: 'timeout', calls: 0, secret }),
    'utf8',
  );
  writeFileSync(
    helperPath,
    `#!/usr/bin/env node
import { readFileSync, writeFileSync } from 'node:fs';
const statePath = ${JSON.stringify(statePath)};
const state = JSON.parse(readFileSync(statePath, 'utf8'));
state.calls += 1;
writeFileSync(statePath, JSON.stringify(state));
if (state.mode === 'timeout') {
  setTimeout(() => process.exit(0), 5000);
} else if (state.mode === 'exit1') {
  process.exit(1);
} else if (state.mode === 'ok') {
  process.stdout.write(state.secret);
  process.exit(0);
} else {
  process.exit(2);
}
`,
    'utf8',
  );
  chmodSync(helperPath, 0o755);

  try {
    const vault = new GeminiKeyVault({
      baseDataDir: join(root, 'data'),
      nativeHelperPath: helperPath,
      nativeBackend: 'windows-dpapi',
      nativeHelperTimeoutMs: 1_500,
      failureBackoffBaseMs: 40,
      failureBackoffMaxMs: 80,
    });

    // 1. Timeout on first read returns null without latching loaded = true and arms backoff
    assert.equal(vault.getKey(), null);
    assert.equal((JSON.parse(readFileSync(statePath, 'utf8')) as { calls: number }).calls, 1);

    // Inside backoff window, repeated reads serve from cache without spawning helper
    assert.equal(vault.getKey(), null);
    assert.equal((JSON.parse(readFileSync(statePath, 'utf8')) as { calls: number }).calls, 1);

    // 2. After backoff expires, exit code 1 on async refresh also leaves loaded = false
    await new Promise((r) => setTimeout(r, 55));
    writeFileSync(
      statePath,
      JSON.stringify({ mode: 'exit1', calls: 1, secret }),
      'utf8',
    );
    await vault.refreshAsync();
    assert.equal(vault.getKey(), null);
    assert.equal((JSON.parse(readFileSync(statePath, 'utf8')) as { calls: number }).calls, 2);

    // 3. Once helper recovers and backoff expires, next read schedules async refresh and latches the saved key
    writeFileSync(
      statePath,
      JSON.stringify({ mode: 'ok', calls: 2, secret }),
      'utf8',
    );
    await new Promise((r) => setTimeout(r, 95));
    // First read after backoff expiry triggers non-blocking refreshAsync() and returns cached null immediately
    assert.equal(vault.getKey(), null);
    await vault.refreshAsync();
    assert.equal(vault.getKey(), secret);
    assert.equal(vault.getStorageBackend(), 'windows-dpapi');

    // 4. Subsequent read uses latched cache without re-invoking helper
    const callsAfterSuccess = (JSON.parse(readFileSync(statePath, 'utf8')) as { calls: number }).calls;
    assert.equal(vault.getKey(), secret);
    assert.equal(
      (JSON.parse(readFileSync(statePath, 'utf8')) as { calls: number }).calls,
      callsAfterSuccess,
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('GeminiKeyVault backs off transient native helper read failures (exit code 1 and timeout), recovers asynchronously, and caches definitive not-found (exit code 2)', async () => {
  const root = mkdtempSync(join(tmpdir(), 'hi0-vault-retry-test-'));
  const helperPath = join(root, 'mock-retry-helper.mjs');
  const statePath = join(root, 'state.json');
  const countPath = join(root, 'get-count.txt');
  const secret = 'AIzaSyRecoveredAfterTransientFailure1234';

  writeFileSync(
    helperPath,
    `#!/usr/bin/env node
import { existsSync, readFileSync, writeFileSync, appendFileSync } from 'node:fs';
const args = process.argv.slice(2);
const action = args[1];
const state = existsSync(${JSON.stringify(statePath)}) ? JSON.parse(readFileSync(${JSON.stringify(statePath)}, 'utf8')) : { mode: 'not-found' };
if (action === 'get') {
  appendFileSync(${JSON.stringify(countPath)}, 'get\\n');
  if (state.mode === 'exit1') {
    process.stderr.write('Keychain is locked (errSecInteractionNotAllowed)');
    process.exit(1);
  }
  if (state.mode === 'timeout') {
    setTimeout(() => process.exit(0), 5_000);
    // Keep event loop alive until killed by parent timeout
  } else if (state.mode === 'not-found') {
    process.exit(2);
  } else if (state.mode === 'found') {
    process.stdout.write(state.secret || '');
    process.exit(0);
  } else {
    process.exit(1);
  }
} else if (action === 'set') {
  const input = readFileSync(0, 'utf8').trim();
  writeFileSync(${JSON.stringify(statePath)}, JSON.stringify({ mode: 'found', secret: input }));
  process.exit(0);
} else {
  process.exit(0);
}
`,
    'utf8',
  );
  chmodSync(helperPath, 0o755);

  const readGetCount = (): number => {
    try {
      return readFileSync(countPath, 'utf8').trim().split('\n').filter(Boolean).length;
    } catch {
      return 0;
    }
  };

  try {
    // 1. Transient exit code 1 -> suppresses retries during backoff, then recovers asynchronously after backoff expires
    writeFileSync(statePath, JSON.stringify({ mode: 'exit1' }));
    const vault1 = new GeminiKeyVault({
      baseDataDir: join(root, 'data1'),
      nativeHelperPath: helperPath,
      nativeBackend: 'macos-keychain',
      nativeHelperTimeoutMs: 2_000,
      failureBackoffBaseMs: 40,
      failureBackoffMaxMs: 80,
    });
    assert.equal(vault1.getKey(), null);
    assert.equal(vault1.getStatus().configured, false);
    assert.equal(readGetCount(), 1, 'reads within failure backoff window must not re-spawn helper');

    writeFileSync(statePath, JSON.stringify({ mode: 'found', secret }));
    await new Promise((r) => setTimeout(r, 55));
    // Triggers non-blocking background refresh
    assert.equal(vault1.getKey(), null);
    await vault1.refreshAsync();
    assert.equal(vault1.getKey(), secret);
    assert.equal(vault1.getStatus().configured, true);
    // Once found, loaded is latched so no further helper get calls occur
    const countAfterFound = readGetCount();
    assert.equal(countAfterFound, 2);
    assert.equal(vault1.getKey(), secret);
    assert.equal(readGetCount(), countAfterFound);

    // 2. Transient timeout -> suppresses retries during backoff, then recovers asynchronously after backoff expires
    writeFileSync(countPath, '');
    writeFileSync(statePath, JSON.stringify({ mode: 'timeout' }));
    const vault2 = new GeminiKeyVault({
      baseDataDir: join(root, 'data2'),
      nativeHelperPath: helperPath,
      nativeBackend: 'macos-keychain',
      nativeHelperTimeoutMs: 1_500,
      failureBackoffBaseMs: 40,
      failureBackoffMaxMs: 80,
    });
    assert.equal(vault2.getKey(), null);
    assert.equal(vault2.getKey(), null);
    assert.equal(readGetCount(), 1, 'timeout must arm failure backoff');

    writeFileSync(statePath, JSON.stringify({ mode: 'found', secret }));
    await new Promise((r) => setTimeout(r, 55));
    assert.equal(vault2.getKey(), null);
    await vault2.refreshAsync();
    assert.equal(vault2.getKey(), secret);
    assert.equal(readGetCount(), 2, 'timeout must recover asynchronously after backoff expiry');

    // 3. Definitive not-found (exit code 2) -> latches loaded = true so later calls do not re-invoke helper
    writeFileSync(countPath, '');
    writeFileSync(statePath, JSON.stringify({ mode: 'not-found' }));
    const vault3 = new GeminiKeyVault({
      baseDataDir: join(root, 'data3'),
      nativeHelperPath: helperPath,
      nativeBackend: 'macos-keychain',
      nativeHelperTimeoutMs: 2_000,
    });
    assert.equal(vault3.getKey(), null);
    assert.equal(vault3.getStatus().configured, false);
    assert.equal(vault3.getKey(), null);
    assert.equal(readGetCount(), 1, 'exit code 2 (not-found) must be cached');

    // 4. setKey() succeeds after a prior transient read error and latches loaded = true
    writeFileSync(countPath, '');
    writeFileSync(statePath, JSON.stringify({ mode: 'exit1' }));
    const vault4 = new GeminiKeyVault({
      baseDataDir: join(root, 'data4'),
      nativeHelperPath: helperPath,
      nativeBackend: 'macos-keychain',
      nativeHelperTimeoutMs: 2_000,
    });
    assert.equal(vault4.getKey(), null);
    assert.equal(readGetCount(), 1);

    const replacementKey = 'AIzaSyReplacementKeyAfterReadError9999';
    const setStatus = vault4.setKey(replacementKey);
    assert.equal(setStatus.configured, true);
    assert.equal(vault4.getKey(), replacementKey);
    assert.equal(readGetCount(), 1, 'setKey() must not fail on prior read errors and must latch loaded');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('GeminiKeyVault latches loaded = true on exit code 2 and reads fallback envelopePath if present', () => {
  const root = mkdtempSync(join(tmpdir(), 'hi0-vault-exit2-fallback-'));
  const dataDir = join(root, 'data');
  const helperPath = join(root, 'missing-helper.mjs');
  const callsPath = join(root, 'calls.log');
  const fallbackSecret = 'AIzaSyEncryptedEnvelopeFallbackSecret5555';

  writeFileSync(
    helperPath,
    `#!/usr/bin/env node
import { appendFileSync } from 'node:fs';
appendFileSync(${JSON.stringify(callsPath)}, process.argv.slice(2).join(' ') + '\\n');
process.exit(2);
`,
    'utf8',
  );
  chmodSync(helperPath, 0o755);

  try {
    // Seed an encrypted fallback envelope on disk (no native helper)
    const seedVault = new GeminiKeyVault({ baseDataDir: dataDir });
    seedVault.setKey(fallbackSecret, { verifiedAt: 1700000000000 });

    // Vault with native helper returning exit code 2 falls back to envelopePath and latches loaded = true
    const vaultWithFallback = new GeminiKeyVault({
      baseDataDir: dataDir,
      nativeHelperPath: helperPath,
      nativeBackend: 'windows-dpapi',
    });
    assert.equal(vaultWithFallback.getKey(), fallbackSecret);
    assert.equal(vaultWithFallback.getStorageBackend(), 'encrypted-vault');
    assert.equal(vaultWithFallback.getStatus().storageBackend, 'encrypted-vault');

    // Second read must NOT re-invoke native helper because exit code 2 latched loaded = true
    assert.equal(vaultWithFallback.getKey(), fallbackSecret);
    const callLines = readFileSync(callsPath, 'utf8').trim().split('\n').filter(Boolean);
    assert.equal(callLines.length, 1, 'exit code 2 must latch loaded = true');

    // When neither native nor envelope has a key, exit code 2 still latches loaded = true
    const emptyDataDir = join(root, 'empty-data');
    const emptyVault = new GeminiKeyVault({
      baseDataDir: emptyDataDir,
      nativeHelperPath: helperPath,
      nativeBackend: 'windows-dpapi',
    });
    assert.equal(emptyVault.getKey(), null);
    assert.equal(emptyVault.getKey(), null);
    const allCallLines = readFileSync(callsPath, 'utf8').trim().split('\n').filter(Boolean);
    assert.equal(allCallLines.length, 2, 'empty exit code 2 must also latch loaded = true');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('GeminiKeyVault fails closed on failing native set without downgrading to envelopePath, cleans up legacy envelope on native write, skips redundant writes, and clears both stores', () => {
  const root = mkdtempSync(join(tmpdir(), 'hi0-vault-set-hardening-'));
  const dataDir = join(root, 'data');
  const envelopePath = join(dataDir, 'vault', 'gemini-key.enc.json');
  const masterKeyPath = join(dataDir, 'vault', 'gemini-key.master.key');
  const helperPath = join(root, 'switchable-helper.mjs');
  const statePath = join(root, 'state.json');
  const legacySecret = 'AIzaSyLegacyEnvelopeSecret1111111111';
  const recoveredSecret = 'AIzaSyRecoveredDpapiSecret2222222222';

  writeFileSync(
    statePath,
    JSON.stringify({ failSet: true, failGet: false, setCalls: 0, deleteCalls: 0, stored: null }),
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
  if (state.failGet) process.exit(1);
  if (!state.stored) process.exit(2);
  process.stdout.write(state.stored);
  process.exit(0);
}
if (action === 'set') {
  state.setCalls += 1;
  if (state.failSet) {
    writeFileSync(statePath, JSON.stringify(state));
    process.exit(1);
  }
  state.stored = readFileSync(0, 'utf8').trim();
  writeFileSync(statePath, JSON.stringify(state));
  process.exit(0);
}
if (action === 'delete') {
  state.deleteCalls += 1;
  state.stored = null;
  writeFileSync(statePath, JSON.stringify(state));
  process.exit(0);
}
process.exit(1);
`,
    'utf8',
  );
  chmodSync(helperPath, 0o755);

  try {
    const vault = new GeminiKeyVault({
      baseDataDir: dataDir,
      nativeHelperPath: helperPath,
      nativeBackend: 'windows-dpapi',
    });

    // 1. Failing native set fails closed with GeminiVaultError without creating envelopePath or masterKeyPath
    assert.throws(
      () => vault.setKey(recoveredSecret),
      (err: unknown) =>
        err instanceof Error &&
        err.name === 'GeminiVaultError' &&
        (err as { code?: string }).code === 'VAULT_WRITE_FAILED' &&
        (err as { statusCode?: number }).statusCode === 500,
    );
    assert.throws(() => statSync(envelopePath), 'native set failure must never downgrade to envelopePath');
    assert.throws(() => statSync(masterKeyPath), 'native set failure must never write plaintext master key');

    // 2. Pre-existing CLI envelope (when DPAPI has no entry yet) is cleaned up once DPAPI write succeeds
    const cliVault = new GeminiKeyVault({ baseDataDir: dataDir });
    cliVault.setKey(legacySecret);
    assert.equal(statSync(envelopePath).isFile(), true);

    const migratingVault = new GeminiKeyVault({
      baseDataDir: dataDir,
      nativeHelperPath: helperPath,
      nativeBackend: 'windows-dpapi',
    });
    assert.equal(migratingVault.getKey(), legacySecret);
    assert.equal(migratingVault.getStorageBackend(), 'encrypted-vault');

    const stateBeforeRecovery = JSON.parse(readFileSync(statePath, 'utf8')) as {
      failSet: boolean;
      failGet: boolean;
      setCalls: number;
      deleteCalls: number;
      stored: string | null;
    };
    stateBeforeRecovery.failSet = false;
    writeFileSync(statePath, JSON.stringify(stateBeforeRecovery), 'utf8');

    const recoveredStatus = migratingVault.setKey(recoveredSecret);
    assert.equal(recoveredStatus.configured, true);
    assert.equal(recoveredStatus.storageBackend, 'windows-dpapi');
    assert.throws(() => statSync(envelopePath), 'legacy envelopePath must be removed after DPAPI write succeeds');

    // 3. Redundant setKey with the same secret skips native helper write
    const setCallsBeforeDuplicate = (JSON.parse(readFileSync(statePath, 'utf8')) as { setCalls: number }).setCalls;
    migratingVault.setKey(recoveredSecret);
    const setCallsAfterDuplicate = (JSON.parse(readFileSync(statePath, 'utf8')) as { setCalls: number }).setCalls;
    assert.equal(
      setCallsAfterDuplicate,
      setCallsBeforeDuplicate,
      'redundant setKey with identical secret must skip native helper write',
    );

    // 4. clearKey removes both native and envelope copies
    const cleared = migratingVault.clearKey();
    assert.equal(cleared.configured, false);
    assert.throws(() => statSync(envelopePath), 'clearKey must delete fallback envelopePath');
    const stateAfterClear = JSON.parse(readFileSync(statePath, 'utf8')) as {
      deleteCalls: number;
      stored: string | null;
    };
    assert.equal(stateAfterClear.deleteCalls, 1, 'clearKey must also delete from native helper');
    assert.equal(stateAfterClear.stored, null);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('POST /api/gemini/key performs only one native vault write and returns structured JSON error when native vault write fails', async () => {
  const root = mkdtempSync(join(tmpdir(), 'hi0-gemini-route-hardening-'));
  const dataDir = join(root, 'data');
  const workspaceDir = join(root, 'workspace');
  const helperPath = join(root, 'counting-helper.mjs');
  const statePath = join(root, 'helper-state.json');
  const sampleKey = 'AIzaSyRouteSingleWriteKey1234567890';

  writeFileSync(statePath, JSON.stringify({ failSet: false, setCalls: 0, stored: null }), 'utf8');
  writeFileSync(
    helperPath,
    `#!/usr/bin/env node
import { readFileSync, writeFileSync } from 'node:fs';
const statePath = ${JSON.stringify(statePath)};
const state = JSON.parse(readFileSync(statePath, 'utf8'));
const action = process.argv[3];
if (action === 'get') {
  if (!state.stored) process.exit(2);
  process.stdout.write(state.stored);
  process.exit(0);
}
if (action === 'set') {
  state.setCalls += 1;
  if (state.failSet) {
    writeFileSync(statePath, JSON.stringify(state));
    process.exit(1);
  }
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

  const prevHelper = process.env.HI0_SECRET_VAULT_HELPER;
  const prevBackend = process.env.HI0_SECRET_VAULT_BACKEND;
  process.env.HI0_SECRET_VAULT_HELPER = helperPath;
  process.env.HI0_SECRET_VAULT_BACKEND = 'windows-dpapi';

  const mockFetch = (async () =>
    new Response(JSON.stringify({ models: [{ name: 'models/gemini-2.5-flash' }] }), {
      status: 200,
      headers: { 'Content-Type': 'application/json' },
    })) as typeof fetch;

  const hub = await createHubServer({
    port: 0,
    baseDataDir: dataDir,
    workspaceDir,
    sessionToken: 'b'.repeat(48),
    geminiFetchImpl: mockFetch,
  });

  const authHeaders = {
    'x-hi0-session-token': 'b'.repeat(48),
    'Content-Type': 'application/json',
  };

  try {
    // 1. POST /api/gemini/key must perform exactly ONE native helper write (deduplicating updateProviderConfig)
    const saveRes = await fetch(`${hub.url}/api/gemini/key`, {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({ apiKey: sampleKey, validate: true, setActive: true }),
    });
    assert.equal(saveRes.status, 200);
    const stateAfterPost = JSON.parse(readFileSync(statePath, 'utf8')) as { setCalls: number };
    assert.equal(stateAfterPost.setCalls, 1, 'POST /api/gemini/key must trigger only one vault write');

    // 2. When native helper fails on Windows DPAPI, POST /api/gemini/key fails closed with HTTP 500 JSON (no silent downgrade)
    const brokenKey = 'AIzaSyAllBackendsFailKey9999999999';
    writeFileSync(statePath, JSON.stringify({ failSet: true, setCalls: 1, stored: sampleKey }), 'utf8');

    const failRes = await fetch(`${hub.url}/api/gemini/key`, {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({ apiKey: brokenKey, validate: false, setActive: true }),
    });
    assert.equal(failRes.status, 500);
    const failText = await failRes.text();
    assert.equal(failText.includes(brokenKey), false, 'Error response must never leak raw API key');
    const failJson = JSON.parse(failText) as Record<string, unknown>;
    assert.equal(failJson.ok, false);
    assert.equal(failJson.code, 'VAULT_WRITE_FAILED');
    assert.equal(typeof failJson.error, 'string');
    assert.ok((failJson.error as string).length > 10);
    assert.throws(
      () => statSync(join(dataDir, 'vault', 'gemini-key.enc.json')),
      'failed native write must not create fallback envelope',
    );
  } finally {
    await hub.close();
    if (prevHelper === undefined) delete process.env.HI0_SECRET_VAULT_HELPER;
    else process.env.HI0_SECRET_VAULT_HELPER = prevHelper;
    if (prevBackend === undefined) delete process.env.HI0_SECRET_VAULT_BACKEND;
    else process.env.HI0_SECRET_VAULT_BACKEND = prevBackend;
    rmSync(root, { recursive: true, force: true });
  }
});

test('POST /api/gemini/key returns structured HTTP 500 or 503 JSON on vault write failures without leaking stderr or API keys', async () => {
  const root = mkdtempSync(join(tmpdir(), 'hi0-vault-write-err-test-'));
  const dataDir = join(root, 'data');
  const workspaceDir = join(root, 'workspace');
  const helperPath = join(root, 'mock-write-fail-helper.mjs');
  const modePath = join(root, 'write-mode.txt');
  const apiKey = 'AIzaSySensitiveWriteFailureKey123456789';
  const rawStderrSentinel = 'RAW_SUBPROCESS_STDERR_DETAIL_DO_NOT_EXPOSE';

  writeFileSync(
    helperPath,
    `#!/usr/bin/env node
import { existsSync, readFileSync } from 'node:fs';
const args = process.argv.slice(2);
const action = args[1];
const mode = existsSync(${JSON.stringify(modePath)}) ? readFileSync(${JSON.stringify(modePath)}, 'utf8').trim() : 'exit1';
if (action === 'get') {
  process.exit(2);
}
if (action === 'set') {
  const secret = readFileSync(0, 'utf8').trim();
  if (mode === 'timeout') {
    setTimeout(() => process.exit(0), 5_000);
  } else {
    process.stderr.write(${JSON.stringify(rawStderrSentinel)} + ' ' + secret);
    process.exit(1);
  }
} else {
  process.exit(0);
}
`,
    'utf8',
  );
  chmodSync(helperPath, 0o755);

  const hub = await createHubServer({
    port: 0,
    baseDataDir: dataDir,
    workspaceDir,
    sessionToken: 'b'.repeat(48),
    geminiKeyVaultOptions: {
      nativeHelperPath: helperPath,
      nativeBackend: 'macos-keychain',
      nativeHelperTimeoutMs: 1_500,
    },
  });

  const authHeaders = {
    'x-hi0-session-token': 'b'.repeat(48),
    'Content-Type': 'application/json',
  };

  const warnLogs: string[] = [];
  const origWarn = console.warn;
  console.warn = (...args: unknown[]) => {
    warnLogs.push(args.map((a) => String(a)).join(' '));
  };

  try {
    // 1. Helper exits with code 1 -> HTTP 500 VAULT_WRITE_FAILED, no raw stderr, no API key
    writeFileSync(modePath, 'exit1');
    const failRes = await fetch(`${hub.url}/api/gemini/key`, {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({ apiKey, validate: false }),
    });
    assert.equal(failRes.status, 500);
    const failText = await failRes.text();
    assert.equal(failText.includes(apiKey), false, 'HTTP 500 response must never contain API key');
    assert.equal(
      failText.includes(rawStderrSentinel),
      false,
      'HTTP 500 response must never expose raw subprocess stderr',
    );
    const failJson = JSON.parse(failText) as Record<string, unknown>;
    assert.equal(failJson.ok, false);
    assert.equal(failJson.code, 'VAULT_WRITE_FAILED');
    assert.equal(typeof failJson.error, 'string');

    // Logged diagnostics must redact the raw API key
    assert.ok(warnLogs.length > 0, 'expected diagnostic warning log on vault write failure');
    for (const line of warnLogs) {
      assert.equal(line.includes(apiKey), false, 'Diagnostic logs must redact raw API key');
    }

    // 2. Helper times out -> HTTP 503 VAULT_UNAVAILABLE, no raw subprocess error, no API key
    writeFileSync(modePath, 'timeout');
    const timeoutRes = await fetch(`${hub.url}/api/gemini/key`, {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({ apiKey, validate: false }),
    });
    assert.equal(timeoutRes.status, 503);
    const timeoutText = await timeoutRes.text();
    assert.equal(timeoutText.includes(apiKey), false, 'HTTP 503 response must never contain API key');
    assert.equal(timeoutText.includes('ETIMEDOUT'), false, 'HTTP 503 response must not expose raw subprocess error');
    const timeoutJson = JSON.parse(timeoutText) as Record<string, unknown>;
    assert.equal(timeoutJson.ok, false);
    assert.equal(timeoutJson.code, 'VAULT_UNAVAILABLE');
    assert.equal(typeof timeoutJson.error, 'string');

    // Direct vault.setKey throws typed GeminiVaultError
    const directVault = new GeminiKeyVault({
      baseDataDir: join(root, 'direct'),
      nativeHelperPath: helperPath,
      nativeBackend: 'macos-keychain',
      nativeHelperTimeoutMs: 120,
    });
    assert.throws(
      () => directVault.setKey(apiKey),
      (err: unknown) =>
        err instanceof GeminiVaultError &&
        err.code === 'VAULT_UNAVAILABLE' &&
        err.status === 503 &&
        !err.message.includes(apiKey),
    );
  } finally {
    console.warn = origWarn;
    await hub.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test('GeminiKeyVault.warmupAsync deduplicates in-flight refreshes, suppresses blocking reads during outage, and preserves setKey over stale refresh', async () => {
  const root = mkdtempSync(join(tmpdir(), 'hi0-gemini-warmup-backoff-'));
  const helperPath = join(root, 'slow-helper.mjs');
  const statePath = join(root, 'state.json');
  const countPath = join(root, 'count.log');
  const secret = 'AIzaSyWarmupRecoveredSecret12345678';
  const writtenSecret = 'AIzaSyWrittenWhileWarmupInFlight9999';

  writeFileSync(statePath, JSON.stringify({ mode: 'fail', delayMs: 80, secret }), 'utf8');
  writeFileSync(
    helperPath,
    `#!/usr/bin/env node
import { readFileSync, appendFileSync } from 'node:fs';
const state = JSON.parse(readFileSync(${JSON.stringify(statePath)}, 'utf8'));
const action = process.argv[3];
if (action === 'get') {
  appendFileSync(${JSON.stringify(countPath)}, 'get\\n');
  setTimeout(() => {
    if (state.mode === 'ok') {
      process.stdout.write(state.secret);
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

  try {
    const vault = new GeminiKeyVault({
      baseDataDir: join(root, 'data'),
      nativeHelperPath: helperPath,
      nativeBackend: 'macos-keychain',
      failureBackoffBaseMs: 50,
      failureBackoffMaxMs: 200,
    });

    // Concurrent warmupAsync() and refreshAsync() calls share one in-flight child process
    const p1 = vault.warmupAsync();
    const p2 = vault.refreshAsync();
    // Synchronous reads while warmup is in flight return immediately without spawning execFileSync
    const readStart = performance.now();
    assert.equal(vault.getKey(), null);
    assert.equal(vault.getStatus().configured, false);
    assert.ok(performance.now() - readStart < 25, 'reads during in-flight warmup must be non-blocking');

    await Promise.all([p1, p2]);
    assert.equal(readCount(), 1, 'concurrent warmupAsync/refreshAsync must deduplicate to a single spawn');

    // Repeated reads inside backoff window spawn zero helpers
    for (let i = 0; i < 10; i++) {
      assert.equal(vault.getKey(), null);
    }
    assert.equal(readCount(), 1, 'reads inside backoff window must not spawn helper');

    // Recover helper and wait for backoff expiry -> next read schedules one async refresh
    writeFileSync(statePath, JSON.stringify({ mode: 'ok', delayMs: 20, secret }), 'utf8');
    await new Promise((r) => setTimeout(r, 65));
    assert.equal(vault.getKey(), null);
    await vault.refreshAsync();
    assert.equal(vault.getKey(), secret);
    assert.equal(readCount(), 2, 'recovery after backoff expiry must trigger one async refresh');

    // Verify setKey() during an in-flight warmup is never overwritten when the stale refresh finishes
    writeFileSync(statePath, JSON.stringify({ mode: 'ok', delayMs: 80, secret }), 'utf8');
    const vault2 = new GeminiKeyVault({
      baseDataDir: join(root, 'data2'),
      nativeHelperPath: helperPath,
      nativeBackend: 'macos-keychain',
    });
    const staleWarmup = vault2.warmupAsync();
    vault2.setKey(writtenSecret);
    await staleWarmup;
    assert.equal(vault2.getKey(), writtenSecret, 'stale in-flight warmup must not overwrite newer setKey()');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('GeminiKeyVault.ensureLoadedAsync deduplicates concurrent warmup, enforces timeout without unhandled rejections, and respects failure backoff', async () => {
  const root = mkdtempSync(join(tmpdir(), 'hi0-gemini-ensure-loaded-'));
  const helperPath = join(root, 'controlled-helper.mjs');
  const statePath = join(root, 'state.json');
  const countPath = join(root, 'count.log');
  const secret = 'AIzaSyEnsureLoadedAsyncSecret123456';

  writeFileSync(statePath, JSON.stringify({ mode: 'ok', delayMs: 90, secret }), 'utf8');
  writeFileSync(
    helperPath,
    `#!/usr/bin/env node
import { readFileSync, appendFileSync } from 'node:fs';
const state = JSON.parse(readFileSync(${JSON.stringify(statePath)}, 'utf8'));
const action = process.argv[3];
if (action === 'get') {
  appendFileSync(${JSON.stringify(countPath)}, 'get\\n');
  setTimeout(() => {
    if (state.mode === 'ok') {
      process.stdout.write(state.secret);
      process.exit(0);
    }
    if (state.mode === 'hang') {
      setTimeout(() => process.exit(0), 10_000);
      return;
    }
    process.exit(1);
  }, state.delayMs || 0);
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

  const unhandledRejections: unknown[] = [];
  const onUnhandledRejection = (reason: unknown) => {
    unhandledRejections.push(reason);
  };
  process.on('unhandledRejection', onUnhandledRejection);

  try {
    // 1. Concurrent warmupAsync + ensureLoadedAsync share a single spawn and resolve true
    const vault = new GeminiKeyVault({
      baseDataDir: join(root, 'data1'),
      nativeHelperPath: helperPath,
      nativeBackend: 'macos-keychain',
      nativeHelperTimeoutMs: 2_000,
    });
    const warmup = vault.warmupAsync();
    const [ready1, ready2] = await Promise.all([
      vault.ensureLoadedAsync(1_000),
      vault.ensureLoadedAsync(1_000),
    ]);
    await warmup;
    assert.equal(ready1, true);
    assert.equal(ready2, true);
    assert.equal(vault.getKey(), secret);
    assert.equal(vault.getStatus().configured, true);
    assert.equal(readCount(), 1, 'concurrent warmup + ensureLoadedAsync must deduplicate to one spawn');

    // Already loaded returns true immediately without spawning helper
    assert.equal(await vault.ensureLoadedAsync(50), true);
    assert.equal(readCount(), 1);

    // 2. Hanging helper resolves false within bounded timeout without unhandled rejections
    writeFileSync(countPath, '');
    writeFileSync(statePath, JSON.stringify({ mode: 'hang', delayMs: 0, secret }), 'utf8');
    const hangingVault = new GeminiKeyVault({
      baseDataDir: join(root, 'data2'),
      nativeHelperPath: helperPath,
      nativeBackend: 'macos-keychain',
      nativeHelperTimeoutMs: 400,
    });
    const startedAt = performance.now();
    const readyTimedOut = await hangingVault.ensureLoadedAsync(80);
    const elapsedMs = performance.now() - startedAt;
    assert.equal(readyTimedOut, false);
    assert.ok(elapsedMs < 350, `expected bounded wait (<350ms), got ${Math.round(elapsedMs)}ms`);
    assert.equal(hangingVault.isLoaded(), false);
    // Let the underlying helper timeout finish to confirm no late unhandled rejection occurs
    await new Promise((r) => setTimeout(r, 450));
    assert.equal(unhandledRejections.length, 0, 'hanging helper must never emit unhandledRejection');

    // 3. Failure backoff is respected by ensureLoadedAsync and recovers after backoff expiry
    writeFileSync(countPath, '');
    writeFileSync(statePath, JSON.stringify({ mode: 'fail', delayMs: 10, secret }), 'utf8');
    const backoffVault = new GeminiKeyVault({
      baseDataDir: join(root, 'data3'),
      nativeHelperPath: helperPath,
      nativeBackend: 'macos-keychain',
      nativeHelperTimeoutMs: 1_000,
      failureBackoffBaseMs: 80,
      failureBackoffMaxMs: 200,
    });
    assert.equal(await backoffVault.ensureLoadedAsync(500), false);
    assert.equal(readCount(), 1);

    // Inside backoff window -> returns false immediately without spawning helper
    assert.equal(await backoffVault.ensureLoadedAsync(500), false);
    assert.equal(await backoffVault.ensureLoadedAsync(500), false);
    assert.equal(readCount(), 1, 'ensureLoadedAsync inside backoff window must not spawn helper');

    // After backoff expires and helper recovers -> spawns once and resolves true
    writeFileSync(statePath, JSON.stringify({ mode: 'ok', delayMs: 15, secret }), 'utf8');
    await new Promise((r) => setTimeout(r, 100));
    assert.equal(await backoffVault.ensureLoadedAsync(500), true);
    assert.equal(backoffVault.getKey(), secret);
    assert.equal(readCount(), 2);
  } finally {
    process.off('unhandledRejection', onUnhandledRejection);
    rmSync(root, { recursive: true, force: true });
  }
});

test('GET /api/gemini/key and GET /api/status await delayed native vault warmup on Hub startup', async () => {
  const root = mkdtempSync(join(tmpdir(), 'hi0-hub-startup-warmup-'));
  const dataDir = join(root, 'data');
  const workspaceDir = join(root, 'workspace');
  const helperPath = join(root, 'delayed-startup-helper.mjs');
  const statePath = join(root, 'helper-state.json');
  const sessionToken = 'c'.repeat(48);
  const savedGeminiKey = 'AIzaSyDelayedStartupWarmupKey123456';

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

  const authHeaders = {
    'x-hi0-session-token': sessionToken,
    'Content-Type': 'application/json',
  };

  // 1. Seed a returning user's saved Gemini key via POST /api/gemini/key, then shut down Hub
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
    const saveRes = await fetch(`${seedHub.url}/api/gemini/key`, {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({ apiKey: savedGeminiKey, validate: false, setActive: true }),
    });
    assert.equal(saveRes.status, 200);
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
    // Issue concurrent requests immediately after server start while warmupAsync() is still in flight
    const [keyRes, statusRes] = await Promise.all([
      fetch(`${hub.url}/api/gemini/key`, { headers: authHeaders }),
      fetch(`${hub.url}/api/status`, { headers: authHeaders }),
    ]);

    assert.equal(keyRes.status, 200);
    const keyText = await keyRes.text();
    assert.equal(keyText.includes(savedGeminiKey), false, 'raw Gemini key must never leak');
    const keyJson = JSON.parse(keyText) as { ok?: boolean; configured?: boolean; maskedKey?: string };
    assert.equal(keyJson.ok, true);
    assert.equal(keyJson.configured, true);
    assert.equal(typeof keyJson.maskedKey, 'string');

    assert.equal(statusRes.status, 200);
    const statusJson = (await statusRes.json()) as { ok?: boolean; agentConfigured?: boolean };
    assert.equal(statusJson.ok, true);
    assert.equal(statusJson.agentConfigured, true);
  } finally {
    await hub.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test('POST /api/gemini/key persists best discovered public model and never defaults to gemini-4-carbon', async () => {
  const root = mkdtempSync(join(tmpdir(), 'hi0-gemini-key-model-select-'));
  const dataDir = join(root, 'data');
  const publicKey = 'AIzaSyPublicGeminiVoiceKey1111111111';
  const rotatedPublicKey = 'AIzaSyPublicGeminiVoiceKey2222222222';
  const unvalidatedKey = 'AIzaSyUnvalidatedGeminiKey3333333333';

  const validation = await validateGeminiApiKey(publicKey, {
    fetchImpl: (async () =>
      new Response(
        JSON.stringify({
          models: [
            { name: 'models/text-embedding-004', supportedGenerationMethods: ['embedContent'] },
            { name: 'models/gemini-2.5-flash', supportedGenerationMethods: ['generateContent'] },
            { name: 'models/gemini-2.5-pro', supportedGenerationMethods: ['generateContent'] },
          ],
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      )) as typeof fetch,
  });
  assert.equal(validation.ok, true);
  if (validation.ok) {
    assert.equal(validation.modelsCount, 3);
    assert.deepEqual(validation.discoveredModels, ['gemini-2.5-pro', 'gemini-2.5-flash'].sort());
  }

  const hub = await createHubServer({
    host: '127.0.0.1',
    port: 0,
    baseDataDir: dataDir,
    hostBrowser: null,
    geminiFetchImpl: (async () =>
      new Response(
        JSON.stringify({
          models: [
            { name: 'models/gemini-2.5-flash', supportedGenerationMethods: ['generateContent'] },
            { name: 'models/gemini-2.5-pro', supportedGenerationMethods: ['generateContent'] },
          ],
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      )) as typeof fetch,
  });

  const authHeaders = {
    Authorization: `Bearer ${hub.sessionToken}`,
    'Content-Type': 'application/json',
  };

  try {
    // 1. Save public voice key (setActive=false, validate=true) -> selects gemini-2.5-pro, not gemini-4-carbon
    const saveRes = await fetch(`${hub.url}/api/gemini/key`, {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({ apiKey: publicKey, validate: true, setActive: false }),
    });
    assert.equal(saveRes.status, 200);

    const providersAfterSave = (await (
      await fetch(`${hub.url}/api/managed/providers`, { headers: authHeaders })
    ).json()) as {
      config: { configuredProviders?: Record<string, { model?: string }> };
    };
    assert.equal(providersAfterSave.config.configuredProviders?.gemini?.model, 'gemini-2.5-pro');

    // 2. User pins gemini-2.5-flash, then rotates key -> preserves compatible saved gemini-2.5-flash
    await fetch(`${hub.url}/api/managed/providers/config`, {
      method: 'PUT',
      headers: authHeaders,
      body: JSON.stringify({ provider: 'gemini', model: 'gemini-2.5-flash', setActive: false }),
    });
    const rotateRes = await fetch(`${hub.url}/api/gemini/key`, {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({ apiKey: rotatedPublicKey, validate: true, setActive: false }),
    });
    assert.equal(rotateRes.status, 200);
    const providersAfterRotate = (await (
      await fetch(`${hub.url}/api/managed/providers`, { headers: authHeaders })
    ).json()) as {
      config: { configuredProviders?: Record<string, { model?: string }> };
    };
    assert.equal(
      providersAfterRotate.config.configuredProviders?.gemini?.model,
      'gemini-2.5-flash',
    );

    // 3. Delete and save with validate=false -> falls back to gemini-2.5-pro (never gemini-4-carbon)
    await fetch(`${hub.url}/api/gemini/key`, { method: 'DELETE', headers: authHeaders });
    await fetch(`${hub.url}/api/managed/providers/gemini`, {
      method: 'DELETE',
      headers: authHeaders,
    });
    const skipValRes = await fetch(`${hub.url}/api/gemini/key`, {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({ apiKey: unvalidatedKey, validate: false, setActive: false }),
    });
    assert.equal(skipValRes.status, 200);
    const providersAfterSkip = (await (
      await fetch(`${hub.url}/api/managed/providers`, { headers: authHeaders })
    ).json()) as {
      config: { configuredProviders?: Record<string, { model?: string }> };
    };
    assert.equal(providersAfterSkip.config.configuredProviders?.gemini?.model, 'gemini-2.5-pro');
  } finally {
    await hub.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test('POST /api/gemini/key returns discoveredModels and persists them across initial save, key rotation, and validate=false', async () => {
  const root = mkdtempSync(join(tmpdir(), 'hi0-gemini-key-persist-models-'));
  const dataDir = join(root, 'data');
  const internalKey = 'AIzaSyInternalGoogleStackKey111111111';
  const publicKey = 'AIzaSyPublicAiStudioKey2222222222222';
  const unvalidatedKey = 'AIzaSyUnvalidatedKey3333333333333333';

  const validation = await validateGeminiApiKey(publicKey, {
    fetchImpl: (async () =>
      new Response(
        JSON.stringify({
          models: [
            { name: 'models/gemini-2.5-flash', supportedGenerationMethods: ['generateContent'] },
            { name: 'models/gemini-2.5-pro', supportedGenerationMethods: ['generateContent'] },
          ],
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      )) as typeof fetch,
  });
  assert.equal(validation.ok, true);
  if (validation.ok) {
    assert.deepEqual(validation.discoveredModels, ['gemini-2.5-flash', 'gemini-2.5-pro']);
    assert.deepEqual(
      validation.discoveredModelInfos.map((info) => info.id),
      ['gemini-2.5-flash', 'gemini-2.5-pro'],
    );
  }

  const hub = await createHubServer({
    host: '127.0.0.1',
    port: 0,
    baseDataDir: dataDir,
    hostBrowser: null,
    geminiFetchImpl: (async (_url: string | URL | Request, init?: RequestInit) => {
      const headers = new Headers(init?.headers);
      const key = headers.get('x-goog-api-key') ?? '';
      if (key === internalKey) {
        return new Response(
          JSON.stringify({
            models: [
              { name: 'models/gemini-4-neon', supportedGenerationMethods: ['generateContent'] },
              { name: 'models/gemini-2.5-pro', supportedGenerationMethods: ['generateContent'] },
            ],
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }
      return new Response(
        JSON.stringify({
          models: [
            { name: 'models/gemini-2.5-flash', supportedGenerationMethods: ['generateContent'] },
            { name: 'models/gemini-2.5-pro', supportedGenerationMethods: ['generateContent'] },
          ],
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      );
    }) as typeof fetch,
  });

  const authHeaders = {
    Authorization: `Bearer ${hub.sessionToken}`,
    'Content-Type': 'application/json',
  };

  type ManagedProvidersPayload = {
    config: {
      configuredProviders?: Record<
        string,
        {
          model?: string;
          models?: string[];
          modelInfos?: Array<{ id: string }>;
          lastLatencyMs?: number;
          lastTestedAt?: number;
        }
      >;
    };
  };

  try {
    // 1. Initial save with internal key returns discoveredModels and persists them to /api/managed/providers
    const initialRes = await fetch(`${hub.url}/api/gemini/key`, {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({ apiKey: internalKey, validate: true, setActive: false }),
    });
    assert.equal(initialRes.status, 200);
    const initialJson = (await initialRes.json()) as {
      ok?: boolean;
      discoveredModels?: string[];
    };
    assert.equal(initialJson.ok, true);
    assert.deepEqual(initialJson.discoveredModels, ['gemini-4-neon', 'gemini-2.5-pro']);

    const providersAfterInitial = (await (
      await fetch(`${hub.url}/api/managed/providers`, { headers: authHeaders })
    ).json()) as ManagedProvidersPayload;
    const geminiAfterInitial = providersAfterInitial.config.configuredProviders?.gemini;
    assert.deepEqual(geminiAfterInitial?.models, ['gemini-4-neon', 'gemini-2.5-pro']);
    assert.deepEqual(
      geminiAfterInitial?.modelInfos?.map((info) => info.id),
      ['gemini-4-neon', 'gemini-2.5-pro'],
    );
    assert.ok(typeof geminiAfterInitial?.lastLatencyMs === 'number' && geminiAfterInitial.lastLatencyMs > 0);
    assert.ok(typeof geminiAfterInitial?.lastTestedAt === 'number' && geminiAfterInitial.lastTestedAt > 0);

    // 2. Rotating from internal key to public key overwrites stale internal models instead of keeping them
    const rotateRes = await fetch(`${hub.url}/api/gemini/key`, {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({ apiKey: publicKey, validate: true, setActive: false }),
    });
    assert.equal(rotateRes.status, 200);
    const rotateJson = (await rotateRes.json()) as {
      ok?: boolean;
      discoveredModels?: string[];
    };
    assert.equal(rotateJson.ok, true);
    assert.deepEqual(rotateJson.discoveredModels, ['gemini-2.5-flash', 'gemini-2.5-pro']);

    const providersAfterRotate = (await (
      await fetch(`${hub.url}/api/managed/providers`, { headers: authHeaders })
    ).json()) as ManagedProvidersPayload;
    const geminiAfterRotate = providersAfterRotate.config.configuredProviders?.gemini;
    assert.deepEqual(geminiAfterRotate?.models, ['gemini-2.5-flash', 'gemini-2.5-pro']);
    assert.deepEqual(
      geminiAfterRotate?.modelInfos?.map((info) => info.id),
      ['gemini-2.5-flash', 'gemini-2.5-pro'],
    );
    assert.equal(geminiAfterRotate?.models?.includes('gemini-4-neon'), false);

    // 3. Saving with validate=false omits discoveredModels from response and preserves previously stored models
    const unvalidatedRes = await fetch(`${hub.url}/api/gemini/key`, {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({ apiKey: unvalidatedKey, validate: false, setActive: false }),
    });
    assert.equal(unvalidatedRes.status, 200);
    const unvalidatedJson = (await unvalidatedRes.json()) as Record<string, unknown>;
    assert.equal(unvalidatedJson.ok, true);
    assert.equal('discoveredModels' in unvalidatedJson, false);

    const providersAfterUnvalidated = (await (
      await fetch(`${hub.url}/api/managed/providers`, { headers: authHeaders })
    ).json()) as ManagedProvidersPayload;
    assert.deepEqual(
      providersAfterUnvalidated.config.configuredProviders?.gemini?.models,
      ['gemini-2.5-flash', 'gemini-2.5-pro'],
    );
  } finally {
    await hub.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test('validateGeminiApiKey maps both TimeoutError and AbortError to the timeout error message', async () => {
  const sampleKey = 'AIzaSyTimeoutTestKey1234567890ABCDEF';

  for (const err of [
    new DOMException('The operation was aborted due to timeout', 'TimeoutError'),
    Object.assign(new Error('This operation was aborted'), { name: 'AbortError' }),
  ]) {
    const res = await validateGeminiApiKey(sampleKey, {
      fetchImpl: (async () => {
        throw err;
      }) as typeof fetch,
    });
    assert.equal(res.ok, false);
    if (!res.ok) {
      assert.equal(res.code, 'NETWORK_ERROR');
      assert.equal(res.status, 502);
      assert.equal(
        res.error,
        'Connection to the Gemini API timed out. Check your internet connection or proxy settings and retry.',
      );
    }
  }
});

test('GeminiKeyVault catches windows-dpapi backoff retry rejections and advances backoff', async () => {
  const root = mkdtempSync(join(tmpdir(), 'hi0-gemini-dpapi-retry-'));
  const dataDir = join(root, 'data'), helperPath = join(root, 'helper.mjs'), countPath = join(root, 'count.log');
  new GeminiKeyVault({ baseDataDir: dataDir }).setKey('AIzaSyLegacyDpapiRetrySecret12345');
  writeFileSync(join(dataDir, 'vault', 'gemini-key.master.key'), 'hi0-dpapi-v1:AAAA\n', 'utf8');
  writeFileSync(helperPath, `#!/usr/bin/env node\nimport { appendFileSync, readFileSync } from 'node:fs';\nappendFileSync(${JSON.stringify(countPath)}, 'g\\n');\nprocess.exit(readFileSync(${JSON.stringify(countPath)}, 'utf8').trim().split('\\n').length === 1 ? 1 : 2);\n`, 'utf8'); chmodSync(helperPath, 0o755);
  const unhandled: unknown[] = [], onUnhandled = (err: unknown) => { unhandled.push(err); }; process.on('unhandledRejection', onUnhandled);
  try {
    const readCount = () => { try { return readFileSync(countPath, 'utf8').trim().split('\n').filter(Boolean).length; } catch { return 0; } };
    const vault = new GeminiKeyVault({ baseDataDir: dataDir, nativeHelperPath: helperPath, nativeBackend: 'windows-dpapi', failureBackoffBaseMs: 60, failureBackoffMaxMs: 240, vaultProtection: { platform: 'win32', env: { SystemRoot: 'C:\\Windows' }, execFile: ((f: string, _a: unknown, _o: unknown, cb: (e: null, o: string, s: string) => void) => cb(null, String(f).toLowerCase().includes('whoami') ? 'u\tS-1-5-21-1-2-3' : '', '')) as never, dpapiUnprotect: () => { throw new Error('CryptUnprotectData failed'); } } });
    assert.equal(vault.getKey(), null); assert.equal(vault.isLoaded(), false); assert.equal(readCount(), 1);
    await new Promise((r) => setTimeout(r, 80)); assert.equal(vault.getKey(), null);
    for (let i = 0; i < 40 && readCount() < 2; i++) await new Promise((r) => setTimeout(r, 10));
    await new Promise((r) => setTimeout(r, 30));
    assert.equal(unhandled.length, 0); assert.equal(vault.isLoaded(), false); assert.equal(readCount(), 2);
    for (let i = 0; i < 5; i++) assert.equal(vault.getKey(), null); assert.equal(readCount(), 2);
  } finally { process.off('unhandledRejection', onUnhandled); rmSync(root, { recursive: true, force: true }); }
});
