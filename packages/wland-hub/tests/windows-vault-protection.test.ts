import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { HostConnectorVault } from '../src/connectors/connector-vault.js';
import { GeminiKeyVault, GeminiVaultError } from '../src/gemini-key-vault.js';
import { ProviderSecretVault } from '../src/provider-secret-vault.js';
import {
  DPAPI_SEALED_KEY_PREFIX,
  hardenVaultDirectory,
  hardenVaultFile,
  isDpapiSealedMasterKey,
  loadOrCreateProtectedMasterKey,
  protectWithWindowsDpapi,
  resolveCurrentWindowsUserSid,
  unprotectWithWindowsDpapi,
  WindowsVaultProtectionError,
  type WindowsVaultProtectionRuntime,
  writeAtomicSecure,
} from '../src/windows-vault-protection.js';

const TEST_USER_SID = 'S-1-5-21-3623811015-3361044348-30300820-1013';

interface RecordedSubprocessCall {
  file: string;
  args: string[];
  options: Record<string, unknown> | undefined;
}

function makeFakeDpapiTransform(userTag = 'user-a') {
  const mask = createHash('sha256').update(`fake-dpapi:${userTag}`).digest();
  const header = Buffer.from(`DPAPI:${userTag}:`, 'utf8');

  const protect = (plaintext: Buffer): Buffer => {
    const xored = Buffer.alloc(plaintext.length);
    for (let i = 0; i < plaintext.length; i += 1) {
      xored[i] = plaintext[i]! ^ mask[i % mask.length]!;
    }
    return Buffer.concat([header, xored]);
  };

  const unprotect = (ciphertext: Buffer): Buffer => {
    if (!ciphertext.subarray(0, header.length).equals(header)) {
      throw new Error('CryptUnprotectData failed (error 13): key belongs to another Windows user');
    }
    const body = ciphertext.subarray(header.length);
    const out = Buffer.alloc(body.length);
    for (let i = 0; i < body.length; i += 1) {
      out[i] = body[i]! ^ mask[i % mask.length]!;
    }
    return out;
  };

  return { protect, unprotect };
}

function createSimulatedWin32Runtime(options: {
  userSid?: string;
  userTag?: string;
  failProtect?: boolean;
  failUnprotect?: boolean;
  useSubprocessDpapi?: boolean;
} = {}): {
  runtime: WindowsVaultProtectionRuntime;
  calls: RecordedSubprocessCall[];
  icaclsCalls: RecordedSubprocessCall[];
  powershellCalls: RecordedSubprocessCall[];
} {
  const userSid = options.userSid ?? TEST_USER_SID;
  const dpapi = makeFakeDpapiTransform(options.userTag ?? 'user-a');
  const calls: RecordedSubprocessCall[] = [];
  const icaclsCalls: RecordedSubprocessCall[] = [];
  const powershellCalls: RecordedSubprocessCall[] = [];

  const mockExecFileSync = ((
    file: string,
    args?: readonly string[],
    execOptions?: Record<string, unknown>,
  ) => {
    const record: RecordedSubprocessCall = {
      file,
      args: args ? [...args] : [],
      options: execOptions,
    };
    calls.push(record);

    const lowerFile = file.toLowerCase();
    if (lowerFile.endsWith('whoami.exe')) {
      // Simulate non-English localized domain/username with SID
      return `"WORKSTATION\\ユーザー名","${userSid}"\r\n`;
    }
    if (lowerFile.endsWith('icacls.exe')) {
      icaclsCalls.push(record);
      return 'Successfully processed 1 files; Failed processing 0 files\r\n';
    }
    if (lowerFile.endsWith('powershell.exe')) {
      powershellCalls.push(record);
      const script = record.args[record.args.length - 1] ?? '';
      const inputB64 = typeof execOptions?.input === 'string' ? execOptions.input.trim() : '';
      const inputBytes = Buffer.from(inputB64, 'base64');
      if (script.includes('::Protect(')) {
        if (options.failProtect) {
          throw Object.assign(new Error('CryptProtectData failed (error 5)'), {
            status: 1,
            stderr: 'CryptProtectData failed (error 5)',
          });
        }
        return dpapi.protect(inputBytes).toString('base64');
      }
      if (script.includes('::Unprotect(')) {
        if (options.failUnprotect) {
          throw Object.assign(new Error('CryptUnprotectData failed (error 13)'), {
            status: 1,
            stderr: 'CryptUnprotectData failed (error 13)',
          });
        }
        return dpapi.unprotect(inputBytes).toString('base64');
      }
      throw new Error(`Unexpected powershell script: ${script.slice(0, 80)}`);
    }
    throw new Error(`Unexpected subprocess invocation: ${file}`);
  }) as unknown as typeof execFileSync;

  const runtime: WindowsVaultProtectionRuntime = {
    platform: 'win32',
    env: { SystemRoot: 'C:\\Windows' },
    execFileSync: mockExecFileSync,
    ...(options.useSubprocessDpapi
      ? {}
      : {
          dpapiProtect: (plaintext: Buffer) => {
            if (options.failProtect) {
              throw new Error('CryptProtectData failed (error 5)');
            }
            return dpapi.protect(plaintext);
          },
          dpapiUnprotect: (ciphertext: Buffer) => {
            if (options.failUnprotect) {
              throw new Error('CryptUnprotectData failed (error 13)');
            }
            return dpapi.unprotect(ciphertext);
          },
        }),
  };

  return { runtime, calls, icaclsCalls, powershellCalls };
}

test('Windows DPAPI subprocess helper uses CRYPTPROTECT_UI_FORBIDDEN, stdin-only secret transfer, and windowsHide', () => {
  const { runtime, powershellCalls } = createSimulatedWin32Runtime({ useSubprocessDpapi: true });
  const masterKey = randomBytes(32);
  const rawB64 = masterKey.toString('base64');
  const rawHex = masterKey.toString('hex');

  const sealed = protectWithWindowsDpapi(masterKey, runtime);
  assert.equal(sealed.equals(masterKey), false);
  const unsealed = unprotectWithWindowsDpapi(sealed, runtime);
  assert.deepEqual(unsealed, masterKey);

  assert.equal(powershellCalls.length, 2);
  for (const call of powershellCalls) {
    assert.equal(
      call.file,
      'C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe',
    );
    assert.equal(call.options?.windowsHide, true);
    assert.ok(call.args.includes('-NoProfile'));
    assert.ok(call.args.includes('-NonInteractive'));
    const joinedArgs = call.args.join(' ');
    assert.ok(joinedArgs.includes('CRYPTPROTECT_UI_FORBIDDEN = 0x1'));
    assert.ok(joinedArgs.includes('CryptProtectData'));
    assert.ok(joinedArgs.includes('CryptUnprotectData'));
    // Raw master key must NEVER appear in command arguments
    assert.equal(joinedArgs.includes(rawB64), false);
    assert.equal(joinedArgs.includes(rawHex), false);
  }
  assert.equal(powershellCalls[0]!.options?.input, rawB64);
  assert.equal(powershellCalls[1]!.options?.input, sealed.toString('base64'));
});

test('NTFS ACL helper resolves non-English user SID via whoami.exe and applies owner-only icacls grants', () => {
  const { runtime, icaclsCalls } = createSimulatedWin32Runtime();
  const root = mkdtempSync(join(tmpdir(), 'hi0-win-acl-'));
  const filePath = join(root, 'secret.key');

  try {
    assert.equal(resolveCurrentWindowsUserSid(runtime), TEST_USER_SID);
    hardenVaultDirectory(root, runtime);
    writeAtomicSecure(filePath, 'test-data', runtime);
    hardenVaultFile(filePath, runtime);

    assert.ok(icaclsCalls.length >= 4);
    assert.deepEqual(icaclsCalls[0]!.file, 'C:\\Windows\\System32\\icacls.exe');
    assert.deepEqual(icaclsCalls[0]!.args, [
      root,
      '/inheritance:r',
      '/grant:r',
      '*S-1-5-18:(OI)(CI)F',
      `*${TEST_USER_SID}:(OI)(CI)F`,
    ]);
    assert.equal(icaclsCalls[0]!.options?.windowsHide, true);

    const finalFileCall = icaclsCalls[icaclsCalls.length - 1]!;
    assert.deepEqual(finalFileCall.args, [
      filePath,
      '/inheritance:r',
      '/grant:r',
      '*S-1-5-18:F',
      `*${TEST_USER_SID}:F`,
    ]);

    // When running as SYSTEM itself, avoid duplicate *S-1-5-18 grant
    const sysSim = createSimulatedWin32Runtime({ userSid: 'S-1-5-18' });
    hardenVaultFile(filePath, sysSim.runtime);
    assert.deepEqual(sysSim.icaclsCalls[0]!.args, [
      filePath,
      '/inheritance:r',
      '/grant:r',
      '*S-1-5-18:F',
    ]);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('ProviderSecretVault seals master key with DPAPI, applies NTFS ACLs on create/load, and migrates legacy plaintext keys', () => {
  const root = mkdtempSync(join(tmpdir(), 'hi0-win-provider-vault-'));
  const freshDataDir = join(root, 'fresh');
  const legacyDataDir = join(root, 'legacy');

  try {
    // 1. Fresh Windows vault creates DPAPI-sealed master key and applies NTFS ACLs
    const win1 = createSimulatedWin32Runtime();
    const vault1 = new ProviderSecretVault({
      baseDataDir: freshDataDir,
      vaultProtection: win1.runtime,
    });
    vault1.setApiKey('openai', 'sk-openai-win-dpapi-test-12345');

    const freshVaultDir = join(freshDataDir, 'vault');
    const freshKeyPath = join(freshVaultDir, 'provider-secrets.master.key');
    const freshEncPath = join(freshVaultDir, 'provider-secrets.enc.json');
    const keyFileText = readFileSync(freshKeyPath, 'utf8').trim();
    assert.equal(isDpapiSealedMasterKey(keyFileText), true);
    assert.ok(keyFileText.startsWith(DPAPI_SEALED_KEY_PREFIX));
    // Must not be a raw 32-byte base64 key
    assert.notEqual(Buffer.from(keyFileText, 'base64').length, 32);

    const aclTargetsOnCreate = new Set(win1.icaclsCalls.map((c) => c.args[0]));
    assert.equal(aclTargetsOnCreate.has(freshVaultDir), true);
    assert.equal(aclTargetsOnCreate.has(freshKeyPath), true);
    assert.equal(aclTargetsOnCreate.has(freshEncPath), true);

    // Reload with same Windows user succeeds and hardens directory, key, and envelope on load
    const win2 = createSimulatedWin32Runtime();
    const vault2 = new ProviderSecretVault({
      baseDataDir: freshDataDir,
      vaultProtection: win2.runtime,
    });
    assert.equal(vault2.getApiKey('openai'), 'sk-openai-win-dpapi-test-12345');
    const aclTargetsOnLoad = new Set(win2.icaclsCalls.map((c) => c.args[0]));
    assert.equal(aclTargetsOnLoad.has(freshVaultDir), true);
    assert.equal(aclTargetsOnLoad.has(freshKeyPath), true);
    assert.equal(aclTargetsOnLoad.has(freshEncPath), true);

    // Different Windows user account cannot decrypt copied vault (fails closed)
    const otherUser = createSimulatedWin32Runtime({ userTag: 'user-b' });
    const vaultOtherUser = new ProviderSecretVault({
      baseDataDir: freshDataDir,
      vaultProtection: otherUser.runtime,
    });
    assert.throws(
      () => vaultOtherUser.getApiKey('openai'),
      (err: unknown) => err instanceof WindowsVaultProtectionError && err.operation === 'dpapi-unprotect',
    );

    // 2. Legacy plaintext master key migration on Windows
    const posixVault = new ProviderSecretVault({
      baseDataDir: legacyDataDir,
      vaultProtection: { platform: 'linux' },
    });
    posixVault.setApiKey('anthropic', 'sk-ant-legacy-migrate-67890');
    const legacyKeyPath = join(legacyDataDir, 'vault', 'provider-secrets.master.key');
    const legacyRaw = readFileSync(legacyKeyPath, 'utf8').trim();
    assert.equal(isDpapiSealedMasterKey(legacyRaw), false);
    assert.equal(Buffer.from(legacyRaw, 'base64').length, 32);

    const winMigrate = createSimulatedWin32Runtime();
    const migratedVault = new ProviderSecretVault({
      baseDataDir: legacyDataDir,
      vaultProtection: winMigrate.runtime,
    });
    assert.equal(migratedVault.getApiKey('anthropic'), 'sk-ant-legacy-migrate-67890');

    const migratedKeyText = readFileSync(legacyKeyPath, 'utf8').trim();
    assert.equal(isDpapiSealedMasterKey(migratedKeyText), true);
    assert.equal(migratedKeyText.includes(legacyRaw), false);

    // Subsequent reload decrypts cleanly from the migrated DPAPI key
    const winAfterMigrate = createSimulatedWin32Runtime();
    const reloadedVault = new ProviderSecretVault({
      baseDataDir: legacyDataDir,
      vaultProtection: winAfterMigrate.runtime,
    });
    assert.equal(reloadedVault.getApiKey('anthropic'), 'sk-ant-legacy-migrate-67890');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('GeminiKeyVault seals master key with DPAPI, applies NTFS ACLs on create/load, and migrates legacy plaintext keys', () => {
  const root = mkdtempSync(join(tmpdir(), 'hi0-win-gemini-vault-'));
  const freshDataDir = join(root, 'fresh');
  const legacyDataDir = join(root, 'legacy');

  try {
    const win1 = createSimulatedWin32Runtime();
    const vault1 = new GeminiKeyVault({
      baseDataDir: freshDataDir,
      vaultProtection: win1.runtime,
    });
    vault1.setKey('AIzaSyWinDpapiProtectedKey1234567890');

    const freshVaultDir = join(freshDataDir, 'vault');
    const freshKeyPath = join(freshVaultDir, 'gemini-key.master.key');
    const freshEncPath = join(freshVaultDir, 'gemini-key.enc.json');
    const keyFileText = readFileSync(freshKeyPath, 'utf8').trim();
    assert.equal(isDpapiSealedMasterKey(keyFileText), true);

    const aclTargetsOnCreate = new Set(win1.icaclsCalls.map((c) => c.args[0]));
    assert.equal(aclTargetsOnCreate.has(freshVaultDir), true);
    assert.equal(aclTargetsOnCreate.has(freshKeyPath), true);
    assert.equal(aclTargetsOnCreate.has(freshEncPath), true);

    const win2 = createSimulatedWin32Runtime();
    const vault2 = new GeminiKeyVault({
      baseDataDir: freshDataDir,
      vaultProtection: win2.runtime,
    });
    assert.equal(vault2.getKey(), 'AIzaSyWinDpapiProtectedKey1234567890');
    const aclTargetsOnLoad = new Set(win2.icaclsCalls.map((c) => c.args[0]));
    assert.equal(aclTargetsOnLoad.has(freshVaultDir), true);
    assert.equal(aclTargetsOnLoad.has(freshKeyPath), true);
    assert.equal(aclTargetsOnLoad.has(freshEncPath), true);

    // Legacy plaintext migration
    const posixVault = new GeminiKeyVault({
      baseDataDir: legacyDataDir,
      vaultProtection: { platform: 'linux' },
    });
    posixVault.setKey('AIzaSyLegacyGeminiMigrate0987654321');
    const legacyKeyPath = join(legacyDataDir, 'vault', 'gemini-key.master.key');
    const legacyRaw = readFileSync(legacyKeyPath, 'utf8').trim();
    assert.equal(isDpapiSealedMasterKey(legacyRaw), false);
    assert.equal(Buffer.from(legacyRaw, 'base64').length, 32);

    const winMigrate = createSimulatedWin32Runtime();
    const migratedVault = new GeminiKeyVault({
      baseDataDir: legacyDataDir,
      vaultProtection: winMigrate.runtime,
    });
    assert.equal(migratedVault.getKey(), 'AIzaSyLegacyGeminiMigrate0987654321');
    const migratedKeyText = readFileSync(legacyKeyPath, 'utf8').trim();
    assert.equal(isDpapiSealedMasterKey(migratedKeyText), true);
    assert.equal(migratedKeyText.includes(legacyRaw), false);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('HostConnectorVault seals vault.key with DPAPI, applies NTFS ACLs on create/load, and migrates legacy hex keys', () => {
  const root = mkdtempSync(join(tmpdir(), 'hi0-win-connector-vault-'));
  const freshDataDir = join(root, 'fresh');
  const legacyDataDir = join(root, 'legacy');

  try {
    const win1 = createSimulatedWin32Runtime();
    const vault1 = new HostConnectorVault({
      dataDir: freshDataDir,
      vaultProtection: win1.runtime,
    });
    vault1.setTelegramConnection({
      botUsername: 'hi0_win_bot',
      botId: 42,
      secrets: { botToken: '123456:WIN-DPAPI-TELEGRAM-TOKEN' },
    });

    const freshDir = join(freshDataDir, 'connectors');
    const freshKeyPath = join(freshDir, 'vault.key');
    const freshEncPath = join(freshDir, 'vault.enc.json');
    const keyFileText = readFileSync(freshKeyPath, 'utf8').trim();
    assert.equal(isDpapiSealedMasterKey(keyFileText), true);
    assert.equal(/^[0-9a-fA-F]{64}$/.test(keyFileText), false);

    const aclTargetsOnCreate = new Set(win1.icaclsCalls.map((c) => c.args[0]));
    assert.equal(aclTargetsOnCreate.has(freshDir), true);
    assert.equal(aclTargetsOnCreate.has(freshKeyPath), true);
    assert.equal(aclTargetsOnCreate.has(freshEncPath), true);

    const win2 = createSimulatedWin32Runtime();
    const vault2 = new HostConnectorVault({
      dataDir: freshDataDir,
      vaultProtection: win2.runtime,
    });
    assert.equal(vault2.getTelegramSecrets()?.botToken, '123456:WIN-DPAPI-TELEGRAM-TOKEN');
    const aclTargetsOnLoad = new Set(win2.icaclsCalls.map((c) => c.args[0]));
    assert.equal(aclTargetsOnLoad.has(freshDir), true);
    assert.equal(aclTargetsOnLoad.has(freshKeyPath), true);
    assert.equal(aclTargetsOnLoad.has(freshEncPath), true);

    // Legacy plaintext hex key migration
    const posixVault = new HostConnectorVault({
      dataDir: legacyDataDir,
      vaultProtection: { platform: 'linux' },
    });
    posixVault.setTelegramConnection({
      botUsername: 'hi0_legacy_bot',
      botId: 99,
      secrets: { botToken: '999999:LEGACY-HEX-TELEGRAM-TOKEN' },
    });
    const legacyKeyPath = join(legacyDataDir, 'connectors', 'vault.key');
    const legacyHex = readFileSync(legacyKeyPath, 'utf8').trim();
    assert.equal(/^[0-9a-fA-F]{64}$/.test(legacyHex), true);

    const winMigrate = createSimulatedWin32Runtime();
    const migratedVault = new HostConnectorVault({
      dataDir: legacyDataDir,
      vaultProtection: winMigrate.runtime,
    });
    assert.equal(migratedVault.getTelegramSecrets()?.botToken, '999999:LEGACY-HEX-TELEGRAM-TOKEN');
    const migratedKeyText = readFileSync(legacyKeyPath, 'utf8').trim();
    assert.equal(isDpapiSealedMasterKey(migratedKeyText), true);
    assert.equal(migratedKeyText.includes(legacyHex), false);

    // Different Windows user account cannot open migrated connector vault
    const otherUser = createSimulatedWin32Runtime({ userTag: 'user-b' });
    assert.throws(
      () =>
        new HostConnectorVault({
          dataDir: legacyDataDir,
          vaultProtection: otherUser.runtime,
        }),
      (err: unknown) => err instanceof WindowsVaultProtectionError && err.operation === 'dpapi-unprotect',
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('Vaults fail closed when Windows DPAPI sealing fails and never write plaintext master keys', () => {
  const root = mkdtempSync(join(tmpdir(), 'hi0-win-fail-closed-'));

  try {
    const failing = createSimulatedWin32Runtime({ failProtect: true });

    // ProviderSecretVault fails closed with GeminiVaultError and writes no key file
    const providerDir = join(root, 'provider');
    const providerVault = new ProviderSecretVault({
      baseDataDir: providerDir,
      vaultProtection: failing.runtime,
    });
    assert.throws(
      () => providerVault.setApiKey('openai', 'sk-fail-closed-provider'),
      (err: unknown) => err instanceof GeminiVaultError && err.code === 'VAULT_WRITE_FAILED',
    );
    assert.equal(existsSync(join(providerDir, 'vault', 'provider-secrets.master.key')), false);
    assert.equal(existsSync(join(providerDir, 'vault', 'provider-secrets.enc.json')), false);

    // GeminiKeyVault fails closed with GeminiVaultError and writes no key file
    const geminiDir = join(root, 'gemini');
    const geminiVault = new GeminiKeyVault({
      baseDataDir: geminiDir,
      vaultProtection: failing.runtime,
    });
    assert.throws(
      () => geminiVault.setKey('AIzaSyFailClosedGeminiKey1234567890'),
      (err: unknown) => err instanceof GeminiVaultError && err.code === 'VAULT_WRITE_FAILED',
    );
    assert.equal(existsSync(join(geminiDir, 'vault', 'gemini-key.master.key')), false);
    assert.equal(existsSync(join(geminiDir, 'vault', 'gemini-key.enc.json')), false);

    // HostConnectorVault defers init on empty dir, fails closed with WindowsVaultProtectionError on write, and writes no key file
    const connectorDir = join(root, 'connector');
    const connectorVault = new HostConnectorVault({
      dataDir: connectorDir,
      vaultProtection: failing.runtime,
    });
    assert.equal(existsSync(join(connectorDir, 'connectors', 'vault.key')), false);
    assert.throws(
      () =>
        connectorVault.setTelegramConnection({
          botUsername: 'hi0_fail_closed_bot',
          botId: 42,
          secrets: { botToken: '123456:FAIL-CLOSED-TELEGRAM-TOKEN' },
        }),
      (err: unknown) => err instanceof WindowsVaultProtectionError && err.operation === 'dpapi-protect',
    );
    assert.equal(existsSync(join(connectorDir, 'connectors', 'vault.key')), false);
    assert.equal(existsSync(join(connectorDir, 'connectors', 'vault.enc.json')), false);
    assert.equal(connectorVault.getPublicSnapshot().telegram.connected, false);

    // Loading a DPAPI-sealed key on non-Windows fails closed with unsupported-platform
    const sealedDir = join(root, 'cross-platform');
    const winOk = createSimulatedWin32Runtime();
    loadOrCreateProtectedMasterKey({
      vaultDir: sealedDir,
      masterKeyPath: join(sealedDir, 'vault.key'),
      legacyEncoding: 'hex',
      runtime: winOk.runtime,
    });
    assert.throws(
      () =>
        loadOrCreateProtectedMasterKey({
          vaultDir: sealedDir,
          masterKeyPath: join(sealedDir, 'vault.key'),
          legacyEncoding: 'hex',
          runtime: { platform: 'linux' },
        }),
      (err: unknown) =>
        err instanceof WindowsVaultProtectionError && err.operation === 'unsupported-platform',
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('Explicit masterKey and HI0_VAULT_MASTER_KEY bypass DPAPI keyfile creation while preserving ACL and POSIX behavior', () => {
  const root = mkdtempSync(join(tmpdir(), 'hi0-win-override-'));
  const prevEnv = process.env.HI0_VAULT_MASTER_KEY;

  try {
    // Explicit masterKey override on simulated win32 bypasses DPAPI and key file creation, still hardens envelope
    const winExplicit = createSimulatedWin32Runtime({ failProtect: true });
    const explicitDir = join(root, 'explicit');
    const explicitVault = new HostConnectorVault({
      dataDir: explicitDir,
      masterKey: randomBytes(32),
      vaultProtection: winExplicit.runtime,
    });
    explicitVault.setTelegramConnection({
      botUsername: 'hi0_override_bot',
      botId: 7,
      secrets: { botToken: '777777:EXPLICIT-MASTER-KEY-TOKEN' },
    });
    assert.equal(existsSync(join(explicitDir, 'connectors', 'vault.key')), false);
    assert.ok(winExplicit.icaclsCalls.some((c) => c.args[0] === join(explicitDir, 'connectors', 'vault.enc.json')));

    // HI0_VAULT_MASTER_KEY env override bypasses DPAPI and key file creation
    process.env.HI0_VAULT_MASTER_KEY = 'shared-roaming-master-passphrase';
    const winEnv = createSimulatedWin32Runtime({ failProtect: true });
    const envDir = join(root, 'env-override');
    const envVault = new GeminiKeyVault({
      baseDataDir: envDir,
      vaultProtection: winEnv.runtime,
    });
    envVault.setKey('AIzaSyEnvOverrideGeminiKey1234567890');
    assert.equal(existsSync(join(envDir, 'vault', 'gemini-key.master.key')), false);
    assert.ok(winEnv.icaclsCalls.some((c) => c.args[0] === join(envDir, 'vault', 'gemini-key.enc.json')));

    // POSIX mode preserves 0o700/0o600 and never invokes Windows commands
    if (process.platform !== 'win32') {
      delete process.env.HI0_VAULT_MASTER_KEY;
      const posixDir = join(root, 'posix');
      const posixKeyPath = join(posixDir, 'vault', 'provider-secrets.master.key');
      const posixVault = new ProviderSecretVault({
        baseDataDir: posixDir,
        vaultProtection: {
          platform: 'linux',
          execFileSync: (() => {
            throw new Error('Windows commands must never run on POSIX');
          }) as unknown as typeof execFileSync,
        },
      });
      posixVault.setApiKey('openai', 'sk-posix-unchanged');
      assert.equal(statSync(join(posixDir, 'vault')).mode & 0o777, 0o700);
      assert.equal(statSync(posixKeyPath).mode & 0o777, 0o600);
      assert.equal(isDpapiSealedMasterKey(readFileSync(posixKeyPath, 'utf8')), false);
    }
  } finally {
    if (prevEnv === undefined) {
      delete process.env.HI0_VAULT_MASTER_KEY;
    } else {
      process.env.HI0_VAULT_MASTER_KEY = prevEnv;
    }
    rmSync(root, { recursive: true, force: true });
  }
});

test('HI0_SECRET_VAULT_HELPER routes Windows DPAPI protect/unprotect through native Hi0.exe without spawning PowerShell', () => {
  const dpapi = makeFakeDpapiTransform('native-helper-user');
  const helperPath = 'C:\\Program Files\\Hi0\\Hi0.exe';
  const helperCalls: RecordedSubprocessCall[] = [];
  const powershellCalls: RecordedSubprocessCall[] = [];

  const mockExecFileSync = ((
    file: string,
    args?: readonly string[],
    execOptions?: Record<string, unknown>,
  ) => {
    const record: RecordedSubprocessCall = {
      file,
      args: args ? [...args] : [],
      options: execOptions,
    };
    if (file === helperPath) {
      helperCalls.push(record);
      const action = record.args[1];
      const inputB64 = typeof execOptions?.input === 'string' ? execOptions.input.trim() : '';
      const inputBytes = Buffer.from(inputB64, 'base64');
      if (action === 'protect') {
        return dpapi.protect(inputBytes).toString('base64');
      }
      if (action === 'unprotect') {
        return dpapi.unprotect(inputBytes).toString('base64');
      }
      throw Object.assign(new Error('unsupported action'), { status: 1 });
    }
    if (file.toLowerCase().endsWith('powershell.exe')) {
      powershellCalls.push(record);
      throw new Error('powershell.exe must not be invoked when HI0_SECRET_VAULT_HELPER succeeds');
    }
    throw new Error(`Unexpected subprocess invocation: ${file}`);
  }) as unknown as typeof execFileSync;

  const runtime: WindowsVaultProtectionRuntime = {
    platform: 'win32',
    env: {
      SystemRoot: 'C:\\Windows',
      HI0_SECRET_VAULT_HELPER: helperPath,
    },
    execFileSync: mockExecFileSync,
  };

  const masterKey = randomBytes(32);
  const rawB64 = masterKey.toString('base64');
  const rawHex = masterKey.toString('hex');

  const sealed = protectWithWindowsDpapi(masterKey, runtime);
  assert.equal(sealed.equals(masterKey), false);
  const unsealed = unprotectWithWindowsDpapi(sealed, runtime);
  assert.deepEqual(unsealed, masterKey);

  assert.equal(powershellCalls.length, 0);
  assert.equal(helperCalls.length, 2);
  assert.deepEqual(helperCalls[0]!.args, ['--hi0-vault', 'protect', '--stdin']);
  assert.deepEqual(helperCalls[1]!.args, ['--hi0-vault', 'unprotect', '--stdin']);
  for (const call of helperCalls) {
    assert.equal(call.options?.windowsHide, true);
    const joined = call.args.join(' ');
    assert.equal(joined.includes(rawB64), false);
    assert.equal(joined.includes(rawHex), false);
  }
  assert.equal(helperCalls[0]!.options?.input, rawB64);
  assert.equal(helperCalls[1]!.options?.input, sealed.toString('base64'));
});

test('Windows DPAPI falls back to PowerShell on older Hi0.exe version skew and fails closed if both fail', () => {
  const dpapi = makeFakeDpapiTransform('fallback-user');
  const helperPath = 'C:\\Program Files\\Hi0\\Hi0.exe';
  const helperCalls: RecordedSubprocessCall[] = [];
  const powershellCalls: RecordedSubprocessCall[] = [];
  let failPowerShell = false;

  const mockExecFileSync = ((
    file: string,
    args?: readonly string[],
    execOptions?: Record<string, unknown>,
  ) => {
    const record: RecordedSubprocessCall = {
      file,
      args: args ? [...args] : [],
      options: execOptions,
    };
    if (file === helperPath) {
      helperCalls.push(record);
      // Simulate older Hi0.exe returning exit code 1 for unknown `protect`/`unprotect` action
      throw Object.assign(new Error('Command failed with exit code 1'), {
        status: 1,
        stderr: '',
      });
    }
    if (file.toLowerCase().endsWith('powershell.exe')) {
      powershellCalls.push(record);
      if (failPowerShell) {
        throw Object.assign(new Error('Add-Type blocked by ConstrainedLanguage mode'), {
          status: 1,
          stderr: 'Cannot add type in ConstrainedLanguage mode',
        });
      }
      const script = record.args[record.args.length - 1] ?? '';
      const inputB64 = typeof execOptions?.input === 'string' ? execOptions.input.trim() : '';
      const inputBytes = Buffer.from(inputB64, 'base64');
      return script.includes('::Protect(')
        ? dpapi.protect(inputBytes).toString('base64')
        : dpapi.unprotect(inputBytes).toString('base64');
    }
    throw new Error(`Unexpected subprocess invocation: ${file}`);
  }) as unknown as typeof execFileSync;

  const runtime: WindowsVaultProtectionRuntime = {
    platform: 'win32',
    env: {
      SystemRoot: 'C:\\Windows',
      HI0_SECRET_VAULT_HELPER: helperPath,
    },
    execFileSync: mockExecFileSync,
  };

  const masterKey = randomBytes(32);
  const sealed = protectWithWindowsDpapi(masterKey, runtime);
  const unsealed = unprotectWithWindowsDpapi(sealed, runtime);
  assert.deepEqual(unsealed, masterKey);
  assert.equal(helperCalls.length, 2);
  assert.equal(powershellCalls.length, 2);

  // If both native helper and PowerShell fail, must fail closed and never leak raw key material
  failPowerShell = true;
  assert.throws(
    () => protectWithWindowsDpapi(masterKey, runtime),
    (err: unknown) => {
      assert.ok(err instanceof WindowsVaultProtectionError);
      assert.equal(err.operation, 'dpapi-protect');
      assert.equal(err.message.includes(masterKey.toString('base64')), false);
      assert.equal(err.message.includes(masterKey.toString('hex')), false);
      assert.ok(err.message.includes('native helper:'));
      assert.ok(err.message.includes('powershell fallback:'));
      return true;
    },
  );
});

test('HostConnectorVault defers directory hardening, key creation, and disk loading until write or warmupAsync', async () => {
  const root = mkdtempSync(join(tmpdir(), 'hi0-win-lazy-connector-vault-'));
  const helperPath = 'C:\\Program Files\\Hi0\\Hi0.exe';
  const dpapi = makeFakeDpapiTransform('lazy-user');
  const calls: RecordedSubprocessCall[] = [];

  const mockExecFileSync = ((
    file: string,
    args?: readonly string[],
    execOptions?: Record<string, unknown>,
  ) => {
    const record: RecordedSubprocessCall = {
      file,
      args: args ? [...args] : [],
      options: execOptions,
    };
    calls.push(record);
    const lower = file.toLowerCase();
    if (lower.endsWith('whoami.exe')) {
      return `"WORKSTATION\\User","${TEST_USER_SID}"\r\n`;
    }
    if (lower.endsWith('icacls.exe')) {
      return 'Successfully processed 1 files; Failed processing 0 files\r\n';
    }
    if (file === helperPath) {
      const action = record.args[1];
      const inputB64 = typeof execOptions?.input === 'string' ? execOptions.input.trim() : '';
      const inputBytes = Buffer.from(inputB64, 'base64');
      return action === 'protect'
        ? dpapi.protect(inputBytes).toString('base64')
        : dpapi.unprotect(inputBytes).toString('base64');
    }
    throw new Error(`Unexpected subprocess invocation: ${file}`);
  }) as unknown as typeof execFileSync;

  const runtime: WindowsVaultProtectionRuntime = {
    platform: 'win32',
    env: {
      SystemRoot: 'C:\\Windows',
      HI0_SECRET_VAULT_HELPER: helperPath,
    },
    execFileSync: mockExecFileSync,
  };

  try {
    // 1. Empty dataDir: constructor spawns ZERO subprocesses and creates no directory or key file
    const vault1 = new HostConnectorVault({
      dataDir: root,
      vaultProtection: runtime,
      deferLoad: true,
    });
    assert.equal(calls.length, 0);
    assert.equal(existsSync(join(root, 'connectors')), false);
    assert.equal(vault1.isLoaded(), false);

    // warmupAsync on empty dir still spawns ZERO subprocesses
    const loadedEmpty = await vault1.warmupAsync();
    assert.equal(loadedEmpty, false);
    assert.equal(vault1.isLoaded(), true);
    assert.equal(calls.length, 0);
    assert.equal(existsSync(join(root, 'connectors')), false);

    // 2. First write triggers lazy init using native Hi0.exe helper (never PowerShell)
    vault1.setTelegramConnection({
      botId: 101,
      botUsername: 'hi0_lazy_bot',
      secrets: { botToken: '101010:LAZY-INIT-BOT-TOKEN-1234567890' },
    });
    assert.equal(existsSync(join(root, 'connectors', 'vault.key')), true);
    assert.equal(existsSync(join(root, 'connectors', 'vault.enc.json')), true);
    assert.equal(
      isDpapiSealedMasterKey(readFileSync(join(root, 'connectors', 'vault.key'), 'utf8')),
      true,
    );
    assert.equal(
      calls.some((c) => c.file.toLowerCase().endsWith('powershell.exe')),
      false,
    );
    assert.equal(
      calls.some((c) => c.file === helperPath && c.args[1] === 'protect'),
      true,
    );

    // 3. Reloading with deferLoad: true performs zero subprocesses in constructor until warmupAsync()
    calls.length = 0;
    const vault2 = new HostConnectorVault({
      dataDir: root,
      vaultProtection: runtime,
      deferLoad: true,
    });
    assert.equal(calls.length, 0);
    assert.equal(vault2.isLoaded(), false);
    assert.equal(vault2.getPublicSnapshot().telegram.connected, false);

    const loadedPersisted = await vault2.warmupAsync();
    assert.equal(loadedPersisted, true);
    assert.equal(vault2.isLoaded(), true);
    assert.equal(vault2.getPublicSnapshot().telegram.connected, true);
    assert.equal(vault2.getTelegramSecrets()?.botToken, '101010:LAZY-INIT-BOT-TOKEN-1234567890');
    assert.equal(
      calls.some((c) => c.file === helperPath && c.args[1] === 'unprotect'),
      true,
    );
    assert.equal(
      calls.some((c) => c.file.toLowerCase().endsWith('powershell.exe')),
      false,
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
