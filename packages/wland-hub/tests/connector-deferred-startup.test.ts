import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { HostConnectorVault } from '../src/connectors/connector-vault.js';
import { createHubServer } from '../src/server.js';
import {
  isDpapiSealedMasterKey,
  type WindowsVaultProtectionRuntime,
} from '../src/windows-vault-protection.js';

const TEST_USER_SID = 'S-1-5-21-3623811015-3361044348-30300820-1013';
const FAKE_HI0_HELPER = 'C:\\Program Files\\Hi0\\Hi0.exe';

interface RecordedCall {
  file: string;
  args: string[];
}

function createFakeWinDpapiRuntime(options: {
  userTag?: string;
  failProtect?: boolean;
  failUnprotect?: boolean;
  useNativeHelper?: boolean;
} = {}): {
  runtime: WindowsVaultProtectionRuntime;
  calls: RecordedCall[];
} {
  const userTag = options.userTag ?? 'user-a';
  const mask = createHash('sha256').update(`hub-test-dpapi:${userTag}`).digest();
  const header = Buffer.from(`DPAPI:${userTag}:`, 'utf8');
  const calls: RecordedCall[] = [];

  const transformProtect = (plaintext: Buffer): Buffer => {
    if (options.failProtect) {
      throw Object.assign(new Error('CryptProtectData failed (error 5)'), {
        status: 1,
        stderr: 'CryptProtectData failed (error 5)',
      });
    }
    const xored = Buffer.alloc(plaintext.length);
    for (let i = 0; i < plaintext.length; i += 1) {
      xored[i] = plaintext[i]! ^ mask[i % mask.length]!;
    }
    return Buffer.concat([header, xored]);
  };

  const transformUnprotect = (ciphertext: Buffer): Buffer => {
    if (options.failUnprotect || !ciphertext.subarray(0, header.length).equals(header)) {
      throw Object.assign(new Error('CryptUnprotectData failed (error 13)'), {
        status: 1,
        stderr: 'CryptUnprotectData failed (error 13)',
      });
    }
    const body = ciphertext.subarray(header.length);
    const out = Buffer.alloc(body.length);
    for (let i = 0; i < body.length; i += 1) {
      out[i] = body[i]! ^ mask[i % mask.length]!;
    }
    return out;
  };

  const mockExecFileSync = ((
    file: string,
    args?: readonly string[],
    execOptions?: Record<string, unknown>,
  ) => {
    calls.push({ file, args: args ? [...args] : [] });
    const lower = file.toLowerCase();
    if (lower.endsWith('whoami.exe')) {
      return `"WORKSTATION\\User","${TEST_USER_SID}"\r\n`;
    }
    if (lower.endsWith('icacls.exe')) {
      return 'Successfully processed 1 files; Failed processing 0 files\r\n';
    }
    if (file === FAKE_HI0_HELPER) {
      const action = args?.[1];
      const inputB64 = typeof execOptions?.input === 'string' ? execOptions.input.trim() : '';
      const inputBytes = Buffer.from(inputB64, 'base64');
      if (action === 'protect') {
        return transformProtect(inputBytes).toString('base64');
      }
      if (action === 'unprotect') {
        return transformUnprotect(inputBytes).toString('base64');
      }
      throw Object.assign(new Error('Unsupported action'), { status: 1 });
    }
    if (lower.endsWith('powershell.exe')) {
      throw Object.assign(new Error('PowerShell blocked by ConstrainedLanguage / AppLocker'), {
        status: 1,
        stderr: 'PowerShell blocked by policy',
      });
    }
    throw new Error(`Unexpected subprocess invocation: ${file}`);
  }) as unknown as typeof execFileSync;

  const runtime: WindowsVaultProtectionRuntime = {
    platform: 'win32',
    env: {
      SystemRoot: 'C:\\Windows',
      ...(options.useNativeHelper !== false ? { HI0_SECRET_VAULT_HELPER: FAKE_HI0_HELPER } : {}),
    },
    execFileSync: mockExecFileSync,
  };

  return { runtime, calls };
}

async function waitForCondition(
  predicate: () => boolean | Promise<boolean>,
  timeoutMs = 3_000,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await predicate()) return;
    await new Promise((r) => setTimeout(r, 20));
  }
  throw new Error(`Condition not met within ${timeoutMs}ms`);
}

test('createHubServer with empty dataDir invokes zero Windows vault subprocesses before or after HTTP listen', async () => {
  const root = mkdtempSync(join(tmpdir(), 'hi0-hub-empty-boot-'));
  const dataDir = join(root, 'data');
  const workspaceDir = join(root, 'workspace');
  const win = createFakeWinDpapiRuntime();

  const server = await createHubServer({
    host: '127.0.0.1',
    port: 0,
    baseDataDir: dataDir,
    workspaceDir,
    hostBrowser: null,
    connectorOptions: {
      vaultProtection: win.runtime,
      autoConnectSlackOnBoot: false,
      autoConnectTelegramOnBoot: false,
    },
    geminiKeyVaultOptions: {
      vaultProtection: win.runtime,
    },
  });

  try {
    // Immediately after listen: zero whoami/icacls/powershell/Hi0 subprocesses invoked
    assert.equal(win.calls.length, 0);
    assert.equal(existsSync(join(dataDir, 'connectors')), false);

    // Wait for post-listen warmup microtasks/immediates to settle
    await waitForCondition(() => server.connectors.vault.isLoaded());
    assert.equal(win.calls.length, 0);
    assert.equal(existsSync(join(dataDir, 'connectors')), false);

    const healthRes = await fetch(`${server.url}/api/health`);
    assert.equal(healthRes.status, 200);
    const health = (await healthRes.json()) as { ok: boolean; degraded?: boolean };
    assert.equal(health.ok, true);
    assert.equal(health.degraded, false);

    const statusRes = await fetch(`${server.url}/api/connectors/status`, {
      headers: { 'X-Hi0-Session-Token': server.sessionToken },
    });
    assert.equal(statusRes.status, 200);
    const status = (await statusRes.json()) as { ok: boolean; degraded?: boolean; vaultError?: unknown };
    assert.equal(status.ok, true);
    assert.equal(status.degraded, undefined);
    assert.equal(status.vaultError, undefined);
  } finally {
    await server.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test('persisted vault.enc.json with hi0-dpapi-v1: vault.key unseals asynchronously after HTTP listen via native Hi0.exe helper and starts configured workers', async () => {
  const root = mkdtempSync(join(tmpdir(), 'hi0-hub-deferred-load-'));
  const dataDir = join(root, 'data');
  const workspaceDir = join(root, 'workspace');

  // Seed persisted vault with hi0-dpapi-v1: sealed vault.key
  const seedWin = createFakeWinDpapiRuntime();
  const seedVault = new HostConnectorVault({
    dataDir,
    vaultProtection: seedWin.runtime,
  });
  seedVault.setTelegramConnection({
    botId: 888,
    botUsername: 'hi0_deferred_bot',
    secrets: { botToken: '888888:DEFERRED-BOOT-TELEGRAM-TOKEN-1234567890' },
  });
  assert.equal(
    isDpapiSealedMasterKey(readFileSync(join(dataDir, 'connectors', 'vault.key'), 'utf8')),
    true,
  );

  // Boot Hub with a fresh simulated Windows runtime and stubbed Telegram fetch
  const bootWin = createFakeWinDpapiRuntime();
  let telegramPolled = false;
  const stubFetch: typeof fetch = async (input) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
    if (url.includes('/getUpdates')) {
      telegramPolled = true;
      return new Response(JSON.stringify({ ok: true, result: [] }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    }
    return new Response(JSON.stringify({ ok: true, result: {} }), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    });
  };

  const server = await createHubServer({
    host: '127.0.0.1',
    port: 0,
    baseDataDir: dataDir,
    workspaceDir,
    hostBrowser: null,
    connectorOptions: {
      vaultProtection: bootWin.runtime,
      fetchImpl: stubFetch,
      telegramPollTimeoutSec: 0,
      autoConnectSlackOnBoot: false,
      autoConnectTelegramOnBoot: true,
    },
    geminiKeyVaultOptions: {
      vaultProtection: bootWin.runtime,
    },
  });

  try {
    // Wait for async post-listen unseal & worker startup
    await waitForCondition(() => server.connectors.vault.isLoaded() && telegramPolled);

    assert.equal(server.connectors.vault.getPublicSnapshot().telegram.connected, true);
    assert.equal(
      server.connectors.vault.getTelegramSecrets()?.botToken,
      '888888:DEFERRED-BOOT-TELEGRAM-TOKEN-1234567890',
    );
    assert.equal(
      bootWin.calls.some((c) => c.file === FAKE_HI0_HELPER && c.args[1] === 'unprotect'),
      true,
    );
    assert.equal(
      bootWin.calls.some((c) => c.file.toLowerCase().endsWith('powershell.exe')),
      false,
    );
  } finally {
    await server.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test('WindowsVaultProtectionError during connector vault warmup or write isolates error without aborting Hub boot and fails writes closed', async () => {
  const root = mkdtempSync(join(tmpdir(), 'hi0-hub-vault-error-'));
  const dataDir = join(root, 'data');
  const workspaceDir = join(root, 'workspace');

  // Seed vault under user-a, then boot Hub as user-b so DPAPI unprotect throws WindowsVaultProtectionError
  const seedWin = createFakeWinDpapiRuntime({ userTag: 'user-a' });
  const seedVault = new HostConnectorVault({
    dataDir,
    vaultProtection: seedWin.runtime,
  });
  seedVault.setTelegramConnection({
    botId: 777,
    botUsername: 'hi0_user_a_bot',
    secrets: { botToken: '777777:USER-A-SECRET-TELEGRAM-TOKEN-1234567890' },
  });

  const brokenWin = createFakeWinDpapiRuntime({ userTag: 'user-b', failProtect: true, failUnprotect: true });
  const server = await createHubServer({
    host: '127.0.0.1',
    port: 0,
    baseDataDir: dataDir,
    workspaceDir,
    hostBrowser: null,
    connectorOptions: {
      vaultProtection: brokenWin.runtime,
      autoConnectSlackOnBoot: false,
      autoConnectTelegramOnBoot: false,
    },
    geminiKeyVaultOptions: {
      vaultProtection: brokenWin.runtime,
    },
  });

  try {
    // Hub still binds HTTP and serves core health route with degraded connectors entry
    await waitForCondition(() => server.connectors.getVaultError() !== null);

    const healthRes = await fetch(`${server.url}/api/health`);
    assert.equal(healthRes.status, 200);
    const health = (await healthRes.json()) as {
      ok: boolean;
      degraded: boolean;
      degradedSubsystems: Array<{ subsystem: string; message: string }>;
    };
    assert.equal(health.ok, true);
    assert.equal(health.degraded, true);
    assert.ok(health.degradedSubsystems.some((entry) => entry.subsystem === 'connectors'));

    // /api/connectors/status reports degraded + redacted vaultError
    const statusRes = await fetch(`${server.url}/api/connectors/status`, {
      headers: { 'X-Hi0-Session-Token': server.sessionToken },
    });
    assert.equal(statusRes.status, 200);
    const status = (await statusRes.json()) as {
      ok: boolean;
      degraded?: boolean;
      vaultError?: { code: string; message: string; at: number };
    };
    assert.equal(status.ok, true);
    assert.equal(status.degraded, true);
    assert.equal(status.vaultError?.code, 'CONNECTOR_VAULT_UNAVAILABLE');
    assert.ok(status.vaultError?.message.includes('Windows DPAPI'));

    // Write requests fail closed with HTTP 503 and CONNECTOR_VAULT_UNAVAILABLE
    const writeRes = await fetch(`${server.url}/api/connectors/policy`, {
      method: 'PUT',
      headers: {
        'content-type': 'application/json',
        'X-Hi0-Session-Token': server.sessionToken,
      },
      body: JSON.stringify({ requireApprovalForAllWrites: true }),
    });
    assert.equal(writeRes.status, 503);
    const writeBody = (await writeRes.json()) as { ok: boolean; code: string; error: string };
    assert.equal(writeBody.ok, false);
    assert.equal(writeBody.code, 'CONNECTOR_VAULT_UNAVAILABLE');
  } finally {
    await server.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test('synchronous connector subsystem startup error is isolated in createWlandHubServer and fails writes closed', async () => {
  const root = mkdtempSync(join(tmpdir(), 'hi0-hub-sync-vault-error-'));
  const dataDir = join(root, 'data');
  const workspaceDir = join(root, 'workspace');

  const seedWin = createFakeWinDpapiRuntime({ userTag: 'user-a' });
  const seedVault = new HostConnectorVault({
    dataDir,
    vaultProtection: seedWin.runtime,
  });
  seedVault.setTelegramConnection({
    botId: 555,
    botUsername: 'hi0_sync_err_bot',
    secrets: { botToken: '555555:SYNC-ERR-SECRET-TELEGRAM-TOKEN-1234567890' },
  });

  // Force deferLoad: false so createConnectorSubsystem throws WindowsVaultProtectionError synchronously
  const brokenWin = createFakeWinDpapiRuntime({ userTag: 'user-b', failUnprotect: true });
  const server = await createHubServer({
    host: '127.0.0.1',
    port: 0,
    baseDataDir: dataDir,
    workspaceDir,
    hostBrowser: null,
    connectorOptions: {
      deferLoad: false,
      vaultProtection: brokenWin.runtime,
      autoConnectSlackOnBoot: false,
      autoConnectTelegramOnBoot: false,
    },
    geminiKeyVaultOptions: {
      vaultProtection: brokenWin.runtime,
    },
  });

  try {
    const healthRes = await fetch(`${server.url}/api/health`);
    assert.equal(healthRes.status, 200);
    const health = (await healthRes.json()) as {
      ok: boolean;
      degraded: boolean;
      degradedSubsystems: Array<{ subsystem: string; message: string }>;
    };
    assert.equal(health.ok, true);
    assert.equal(health.degraded, true);
    assert.ok(health.degradedSubsystems.some((entry) => entry.subsystem === 'connectors'));

    const statusRes = await fetch(`${server.url}/api/connectors/status`, {
      headers: { 'X-Hi0-Session-Token': server.sessionToken },
    });
    assert.equal(statusRes.status, 200);
    const status = (await statusRes.json()) as {
      ok: boolean;
      degraded?: boolean;
      vaultError?: { code: string; message: string };
    };
    assert.equal(status.degraded, true);
    assert.equal(status.vaultError?.code, 'CONNECTOR_VAULT_UNAVAILABLE');

    // Writes on degraded fallback fail closed with 503
    const writeRes = await fetch(`${server.url}/api/connectors/policy`, {
      method: 'PUT',
      headers: {
        'content-type': 'application/json',
        'X-Hi0-Session-Token': server.sessionToken,
      },
      body: JSON.stringify({ requireApprovalForAllWrites: true }),
    });
    assert.equal(writeRes.status, 503);
    const writeBody = (await writeRes.json()) as { ok: boolean; code: string };
    assert.equal(writeBody.ok, false);
    assert.equal(writeBody.code, 'CONNECTOR_VAULT_UNAVAILABLE');
  } finally {
    await server.close();
    rmSync(root, { recursive: true, force: true });
  }
});
