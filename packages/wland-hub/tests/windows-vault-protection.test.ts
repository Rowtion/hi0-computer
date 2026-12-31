import assert from 'node:assert/strict';
import { execFile, execFileSync } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import test from 'node:test';
import { HostConnectorVault } from '../src/connectors/connector-vault.js';
import { GeminiKeyVault, GeminiVaultError } from '../src/gemini-key-vault.js';
import { ProviderSecretVault } from '../src/provider-secret-vault.js';
import {
  DPAPI_SEALED_KEY_PREFIX,
  hardenVaultDirectory,
  hardenVaultDirectoryAsync,
  hardenVaultFile,
  hardenVaultFileAsync,
  isDpapiSealedMasterKey,
  loadOrCreateProtectedMasterKey,
  loadOrCreateProtectedMasterKeyAsync,
  protectWithWindowsDpapi,
  protectWithWindowsDpapiAsync,
  resolveCurrentWindowsUserSid,
  resolveCurrentWindowsUserSidAsync,
  unprotectWithWindowsDpapi,
  unprotectWithWindowsDpapiAsync,
  WindowsVaultProtectionError,
  type WindowsVaultProtectionRuntime,
  writeAtomicSecure,
  writeAtomicSecureAsync,
} from '../src/windows-vault-protection.js';

const TEST_USER_SID = 'S-1-5-21-3623811015-3361044348-30300820-1013';

interface RecordedSubprocessCall {
  file: string;
  args: string[];
  options: Record<string, unknown> | undefined;
  stdin?: string;
  mode: 'sync' | 'async';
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
  forbidSyncExec?: boolean;
} = {}): {
  runtime: WindowsVaultProtectionRuntime;
  calls: RecordedSubprocessCall[];
  syncCalls: RecordedSubprocessCall[];
  asyncCalls: RecordedSubprocessCall[];
  icaclsCalls: RecordedSubprocessCall[];
  powershellCalls: RecordedSubprocessCall[];
  whoamiCalls: RecordedSubprocessCall[];
} {
  const userSid = options.userSid ?? TEST_USER_SID;
  const dpapi = makeFakeDpapiTransform(options.userTag ?? 'user-a');
  const calls: RecordedSubprocessCall[] = [];
  const syncCalls: RecordedSubprocessCall[] = [];
  const asyncCalls: RecordedSubprocessCall[] = [];
  const icaclsCalls: RecordedSubprocessCall[] = [];
  const powershellCalls: RecordedSubprocessCall[] = [];
  const whoamiCalls: RecordedSubprocessCall[] = [];

  const handleInvocation = (record: RecordedSubprocessCall, stdinText: string): string => {
    calls.push(record);
    if (record.mode === 'sync') {
      syncCalls.push(record);
    } else {
      asyncCalls.push(record);
    }

    const lowerFile = record.file.toLowerCase();
    if (lowerFile.endsWith('whoami.exe')) {
      whoamiCalls.push(record);
      // Simulate non-English localized domain/username with SID
      return `"WORKSTATION\\ユーザー名","${userSid}"\r\n`;
    }
    if (lowerFile.endsWith('icacls.exe')) {
      icaclsCalls.push(record);
      const icaclsArgs = record.args;
      if (icaclsArgs.length < 2 || !icaclsArgs[0]) {
        throw Object.assign(new Error('Invalid parameter'), {
          status: 87,
          stderr: 'Invalid parameter',
        });
      }
      for (let i = 1; i < icaclsArgs.length; i += 1) {
        const arg = icaclsArgs[i]!;
        if (arg === '/inheritance:r') {
          continue;
        }
        if (arg === '/grant:r') {
          const grantSpec = icaclsArgs[i + 1];
          if (!grantSpec || !/^\*S-1-\d+(?:-\d+)+:.+/.test(grantSpec)) {
            throw Object.assign(new Error(`Invalid parameter "${grantSpec ?? ''}"`), {
              status: 87,
              stderr: `Invalid parameter "${grantSpec ?? ''}"`,
            });
          }
          i += 1;
          continue;
        }
        throw Object.assign(new Error(`Invalid parameter "${arg}"`), {
          status: 87,
          stderr: `Invalid parameter "${arg}"`,
        });
      }
      return 'Successfully processed 1 files; Failed processing 0 files\r\n';
    }
    if (lowerFile.endsWith('powershell.exe')) {
      powershellCalls.push(record);
      const script = record.args[record.args.length - 1] ?? '';
      const inputB64 = stdinText.trim();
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
    throw new Error(`Unexpected subprocess invocation: ${record.file}`);
  };

  const mockExecFileSync = ((
    file: string,
    args?: readonly string[],
    execOptions?: Record<string, unknown>,
  ) => {
    if (options.forbidSyncExec) {
      throw new Error(`Unexpected synchronous execFileSync invocation: ${file}`);
    }
    const stdinText = typeof execOptions?.input === 'string' ? execOptions.input : '';
    const record: RecordedSubprocessCall = {
      file,
      args: args ? [...args] : [],
      options: execOptions,
      stdin: stdinText,
      mode: 'sync',
    };
    return handleInvocation(record, stdinText);
  }) as unknown as typeof execFileSync;

  const mockExecFile = ((
    file: string,
    args?: readonly string[],
    execOptions?: Record<string, unknown>,
    callback?: (err: Error | null, stdout: string, stderr: string) => void,
  ) => {
    const stdin = new PassThrough();
    const chunks: Buffer[] = [];
    stdin.on('data', (chunk: Buffer | string) => {
      chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk, 'utf8'));
    });
    stdin.on('end', () => {
      const stdinText = Buffer.concat(chunks).toString('utf8');
      const record: RecordedSubprocessCall = {
        file,
        args: args ? [...args] : [],
        options: execOptions,
        stdin: stdinText,
        mode: 'async',
      };
      setImmediate(() => {
        try {
          const stdout = handleInvocation(record, stdinText);
          callback?.(null, stdout, '');
        } catch (err) {
          const e = err as Error & { stderr?: string };
          callback?.(e, '', e.stderr ?? e.message);
        }
      });
    });
    return { stdin };
  }) as unknown as typeof execFile;

  const runtime: WindowsVaultProtectionRuntime = {
    platform: 'win32',
    env: { SystemRoot: 'C:\\Windows' },
    execFileSync: mockExecFileSync,
    execFile: mockExecFile,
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

  return { runtime, calls, syncCalls, asyncCalls, icaclsCalls, powershellCalls, whoamiCalls };
}

function hasAclForAtomicTarget(icaclsCalls: readonly RecordedSubprocessCall[], targetPath: string): boolean {
  return icaclsCalls.some((c) => {
    const arg = c.args[0];
    return typeof arg === 'string' && (arg === targetPath || (arg.startsWith(`${targetPath}.`) && arg.endsWith('.tmp')));
  });
}

test('Windows DPAPI subprocess helper uses built-in .NET ProtectedData without C# compilation, stdin-only secret transfer, and windowsHide', () => {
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
    assert.ok(joinedArgs.includes('Add-Type -AssemblyName System.Security'));
    assert.ok(joinedArgs.includes('[System.Security.Cryptography.ProtectedData]::'));
    assert.ok(joinedArgs.includes('[System.Security.Cryptography.DataProtectionScope]::CurrentUser'));
    // Must never compile inline C# via Add-Type -TypeDefinition / -Language CSharp
    assert.equal(joinedArgs.includes('-Language CSharp'), false);
    assert.equal(joinedArgs.includes('-TypeDefinition'), false);
    // Raw master key must NEVER appear in command arguments
    assert.equal(joinedArgs.includes(rawB64), false);
    assert.equal(joinedArgs.includes(rawHex), false);
  }
  assert.equal(powershellCalls[0]!.options?.input, rawB64);
  assert.equal(powershellCalls[1]!.options?.input, sealed.toString('base64'));
});

test('NTFS ACL helper resolves non-English user SID, runs icacls.exe once per writeAtomicSecure, and caches hardened directories', (t) => {
  const warnMock = t.mock.method(console, 'warn', () => {});
  const { runtime, icaclsCalls } = createSimulatedWin32Runtime();
  const root = mkdtempSync(join(tmpdir(), 'hi0-win-acl-'));
  const filePath = join(root, 'secret.key');

  try {
    assert.equal(resolveCurrentWindowsUserSid(runtime), TEST_USER_SID);
    hardenVaultDirectory(root, runtime);
    // Second call on same directory is served from cache and does not re-run icacls.exe
    hardenVaultDirectory(root, runtime);
    assert.equal(icaclsCalls.length, 1);

    writeAtomicSecure(filePath, 'test-data', runtime);
    // writeAtomicSecure hardens tmpPath once before rename (preserving ACL across rename)
    assert.equal(icaclsCalls.length, 2);
    assert.ok(icaclsCalls[1]!.args[0]!.startsWith(`${filePath}.`));
    assert.ok(icaclsCalls[1]!.args[0]!.endsWith('.tmp'));

    hardenVaultFile(filePath, runtime);
    assert.equal(icaclsCalls.length, 3);

    assert.deepEqual(icaclsCalls[0]!.file, 'C:\\Windows\\System32\\icacls.exe');
    assert.deepEqual(icaclsCalls[0]!.args, [
      root,
      '/inheritance:r',
      '/grant:r',
      '*S-1-5-18:(OI)(CI)F',
      '/grant:r',
      `*${TEST_USER_SID}:(OI)(CI)F`,
    ]);
    assert.equal(icaclsCalls[0]!.options?.windowsHide, true);

    const finalFileCall = icaclsCalls[icaclsCalls.length - 1]!;
    assert.deepEqual(finalFileCall.args, [
      filePath,
      '/inheritance:r',
      '/grant:r',
      '*S-1-5-18:F',
      '/grant:r',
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

    // Valid icacls invocations must not trigger fallback warnings
    assert.equal(warnMock.mock.callCount(), 0);

    // Simulated icacls.exe rejects bare SID grants without a preceding /grant:r flag (ERROR_INVALID_PARAMETER = 87)
    assert.throws(
      () =>
        runtime.execFileSync!('C:\\Windows\\System32\\icacls.exe', [
          filePath,
          '/inheritance:r',
          '/grant:r',
          '*S-1-5-18:F',
          `*${TEST_USER_SID}:F`,
        ]),
      (err: unknown) => (err as { status?: unknown }).status === 87,
    );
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
    assert.equal(hasAclForAtomicTarget(win1.icaclsCalls, freshKeyPath), true);
    assert.equal(hasAclForAtomicTarget(win1.icaclsCalls, freshEncPath), true);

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
    assert.equal(hasAclForAtomicTarget(win1.icaclsCalls, freshKeyPath), true);
    assert.equal(hasAclForAtomicTarget(win1.icaclsCalls, freshEncPath), true);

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
    assert.equal(hasAclForAtomicTarget(win1.icaclsCalls, freshKeyPath), true);
    assert.equal(hasAclForAtomicTarget(win1.icaclsCalls, freshEncPath), true);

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
    assert.equal(
      hasAclForAtomicTarget(winExplicit.icaclsCalls, join(explicitDir, 'connectors', 'vault.enc.json')),
      true,
    );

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
    assert.equal(
      hasAclForAtomicTarget(winEnv.icaclsCalls, join(envDir, 'vault', 'gemini-key.enc.json')),
      true,
    );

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

test('Async Windows protection helpers use execFile without execFileSync, cache directory ACLs, and run single icacls per write', async () => {
  const sim = createSimulatedWin32Runtime({
    useSubprocessDpapi: true,
    forbidSyncExec: true,
  });
  const root = mkdtempSync(join(tmpdir(), 'hi0-win-async-helpers-'));
  const vaultDir = join(root, 'vault');
  const keyPath = join(vaultDir, 'master.key');
  const dataPath = join(vaultDir, 'secret.json');

  try {
    assert.equal(await resolveCurrentWindowsUserSidAsync(sim.runtime), TEST_USER_SID);

    const plaintext = randomBytes(32);
    const sealed = await protectWithWindowsDpapiAsync(plaintext, sim.runtime);
    assert.equal(sealed.equals(plaintext), false);
    const unsealed = await unprotectWithWindowsDpapiAsync(sealed, sim.runtime);
    assert.deepEqual(unsealed, plaintext);

    assert.equal(sim.powershellCalls.length, 2);
    assert.equal(sim.powershellCalls[0]!.stdin, plaintext.toString('base64'));
    assert.equal(sim.powershellCalls[1]!.stdin, sealed.toString('base64'));
    for (const call of sim.powershellCalls) {
      assert.equal(call.mode, 'async');
      assert.equal(call.options?.windowsHide, true);
      const joinedArgs = call.args.join(' ');
      assert.ok(joinedArgs.includes('Add-Type -AssemblyName System.Security'));
      assert.ok(joinedArgs.includes('[System.Security.Cryptography.ProtectedData]::'));
      assert.equal(joinedArgs.includes('-Language CSharp'), false);
    }

    const createdKey = await loadOrCreateProtectedMasterKeyAsync({
      vaultDir,
      masterKeyPath: keyPath,
      legacyEncoding: 'base64',
      runtime: sim.runtime,
    });
    assert.equal(createdKey.length, 32);
    assert.equal(isDpapiSealedMasterKey(readFileSync(keyPath, 'utf8')), true);

    const icaclsBeforeDirRepeat = sim.icaclsCalls.length;
    await hardenVaultDirectoryAsync(vaultDir, sim.runtime);
    assert.equal(sim.icaclsCalls.length, icaclsBeforeDirRepeat, 'cached directory should skip icacls.exe');

    const icaclsBeforeWrite = sim.icaclsCalls.length;
    await writeAtomicSecureAsync(dataPath, '{"ok":true}\n', sim.runtime);
    assert.equal(sim.icaclsCalls.length, icaclsBeforeWrite + 1, 'writeAtomicSecureAsync should invoke icacls.exe once');
    assert.equal(readFileSync(dataPath, 'utf8'), '{"ok":true}\n');

    await hardenVaultFileAsync(dataPath, sim.runtime);
    assert.equal(sim.icaclsCalls.length, icaclsBeforeWrite + 2);

    // Reloading master key asynchronously returns the exact same 32-byte key
    const reloadedKey = await loadOrCreateProtectedMasterKeyAsync({
      vaultDir,
      masterKeyPath: keyPath,
      legacyEncoding: 'base64',
      runtime: sim.runtime,
    });
    assert.deepEqual(reloadedKey, createdKey);
    assert.equal(sim.syncCalls.length, 0);
    assert.ok(sim.asyncCalls.length > 0);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('GeminiKeyVault and ProviderSecretVault warmupAsync/refreshAsync pre-warm Windows SID and master key asynchronously', async () => {
  const root = mkdtempSync(join(tmpdir(), 'hi0-win-async-warmup-'));
  const geminiDataDir = join(root, 'gemini');
  const providerDataDir = join(root, 'provider');

  try {
    // Seed both vaults on simulated Windows
    const seedGeminiSim = createSimulatedWin32Runtime({ useSubprocessDpapi: true });
    const seedGemini = new GeminiKeyVault({
      baseDataDir: geminiDataDir,
      vaultProtection: seedGeminiSim.runtime,
    });
    seedGemini.setKey('AIzaSyAsyncWarmupGeminiKey1234567890');

    const seedProviderSim = createSimulatedWin32Runtime({ useSubprocessDpapi: true });
    const seedProvider = new ProviderSecretVault({
      baseDataDir: providerDataDir,
      vaultProtection: seedProviderSim.runtime,
    });
    seedProvider.setApiKey('openai', 'sk-async-warmup-provider-key-12345');

    // Reload via warmupAsync / refreshAsync with execFileSync strictly forbidden
    const geminiAsyncSim = createSimulatedWin32Runtime({
      useSubprocessDpapi: true,
      forbidSyncExec: true,
    });
    const geminiVault = new GeminiKeyVault({
      baseDataDir: geminiDataDir,
      vaultProtection: geminiAsyncSim.runtime,
    });
    await geminiVault.warmupAsync();
    assert.equal(geminiVault.isLoaded(), true);
    assert.equal(geminiVault.getKey(), 'AIzaSyAsyncWarmupGeminiKey1234567890');
    assert.equal(geminiAsyncSim.syncCalls.length, 0);
    assert.ok(geminiAsyncSim.whoamiCalls.length >= 1);
    assert.equal(geminiAsyncSim.powershellCalls.length, 1);

    const providerAsyncSim = createSimulatedWin32Runtime({
      useSubprocessDpapi: true,
      forbidSyncExec: true,
    });
    const providerVault = new ProviderSecretVault({
      baseDataDir: providerDataDir,
      vaultProtection: providerAsyncSim.runtime,
    });
    await providerVault.refreshAsync();
    assert.equal(providerVault.isLoaded(), true);
    assert.equal(providerVault.getApiKey('openai'), 'sk-async-warmup-provider-key-12345');
    assert.equal(providerAsyncSim.syncCalls.length, 0);
    assert.ok(providerAsyncSim.whoamiCalls.length >= 1);
    assert.equal(providerAsyncSim.powershellCalls.length, 1);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('loadOrCreateProtectedMasterKey fails closed without overwriting empty or corrupt legacy keyfiles', async () => {
  const root = mkdtempSync(join(tmpdir(), 'hi0-win-corrupt-legacy-'));

  try {
    const cases: Array<{ name: string; legacyEncoding: 'base64' | 'hex'; content: string }> = [
      { name: 'empty-base64', legacyEncoding: 'base64', content: '' },
      { name: 'whitespace-base64', legacyEncoding: 'base64', content: '   \n\t  ' },
      { name: 'truncated-base64', legacyEncoding: 'base64', content: Buffer.from('short-key').toString('base64') },
      { name: 'empty-hex', legacyEncoding: 'hex', content: '' },
      { name: 'truncated-hex', legacyEncoding: 'hex', content: 'deadbeef1234' },
    ];

    for (const tc of cases) {
      const dir = join(root, tc.name);
      mkdirSync(dir, { recursive: true, mode: 0o700 });
      const keyPath = join(dir, 'master.key');
      writeFileSync(keyPath, tc.content, 'utf8');

      // Sync check (win32)
      const winSim = createSimulatedWin32Runtime();
      assert.throws(
        () =>
          loadOrCreateProtectedMasterKey({
            vaultDir: dir,
            masterKeyPath: keyPath,
            legacyEncoding: tc.legacyEncoding,
            runtime: winSim.runtime,
          }),
        (err: unknown) =>
          err instanceof WindowsVaultProtectionError && err.operation === 'invalid-master-key',
        `Expected sync win32 fail-closed for ${tc.name}`,
      );
      assert.equal(readFileSync(keyPath, 'utf8'), tc.content, `File must remain unmodified for ${tc.name}`);

      // Async check (win32)
      const winAsyncSim = createSimulatedWin32Runtime({ forbidSyncExec: true });
      await assert.rejects(
        () =>
          loadOrCreateProtectedMasterKeyAsync({
            vaultDir: dir,
            masterKeyPath: keyPath,
            legacyEncoding: tc.legacyEncoding,
            runtime: winAsyncSim.runtime,
          }),
        (err: unknown) =>
          err instanceof WindowsVaultProtectionError && err.operation === 'invalid-master-key',
        `Expected async win32 fail-closed for ${tc.name}`,
      );
      assert.equal(readFileSync(keyPath, 'utf8'), tc.content, `File must remain unmodified after async load for ${tc.name}`);

      // Sync check (POSIX)
      assert.throws(
        () =>
          loadOrCreateProtectedMasterKey({
            vaultDir: dir,
            masterKeyPath: keyPath,
            legacyEncoding: tc.legacyEncoding,
            runtime: { platform: 'linux' },
          }),
        (err: unknown) =>
          err instanceof WindowsVaultProtectionError && err.operation === 'invalid-master-key',
        `Expected sync POSIX fail-closed for ${tc.name}`,
      );
      assert.equal(readFileSync(keyPath, 'utf8'), tc.content, `File must remain unmodified on POSIX for ${tc.name}`);
    }

    // HostConnectorVault also fails closed without overwriting a truncated legacy vault.key
    const connectorDir = join(root, 'corrupt-connector');
    const connectorsSubdir = join(connectorDir, 'connectors');
    mkdirSync(connectorsSubdir, { recursive: true, mode: 0o700 });
    const connectorKeyPath = join(connectorsSubdir, 'vault.key');
    writeFileSync(connectorKeyPath, 'truncated-key', 'utf8');
    const connectorSim = createSimulatedWin32Runtime();
    const corruptConnectorVault = new HostConnectorVault({
      dataDir: connectorDir,
      vaultProtection: connectorSim.runtime,
    });
    assert.throws(
      () =>
        corruptConnectorVault.setTelegramConnection({
          botUsername: 'hi0_corrupt_key_bot',
          botId: 99,
          secrets: { botToken: '123456:SHOULD-NOT-OVERWRITE-KEY' },
        }),
      (err: unknown) =>
        err instanceof WindowsVaultProtectionError && err.operation === 'invalid-master-key',
    );
    assert.equal(readFileSync(connectorKeyPath, 'utf8'), 'truncated-key');
  } finally {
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
      mode: 'sync',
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
      mode: 'sync',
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
      mode: 'sync',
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

test('resolveCurrentWindowsUserSidAsync clears rejected default cache promise so subsequent lookups retry', async () => {
  const prevSystemRoot = process.env.SystemRoot;
  const prevWindir = process.env.WINDIR;
  const root = mkdtempSync(join(tmpdir(), 'hi0-win-sid-retry-'));
  const missingFirst = join(root, 'missing-first');
  const missingSecond = join(root, 'missing-second');

  try {
    process.env.SystemRoot = missingFirst;
    delete process.env.WINDIR;

    let firstErr: unknown;
    await assert.rejects(
      () => resolveCurrentWindowsUserSidAsync(),
      (err: unknown) => {
        firstErr = err;
        return err instanceof Error;
      },
    );

    process.env.SystemRoot = missingSecond;
    let secondErr: unknown;
    await assert.rejects(
      () => resolveCurrentWindowsUserSidAsync(),
      (err: unknown) => {
        secondErr = err;
        return err instanceof Error;
      },
    );

    assert.notEqual(
      secondErr,
      firstErr,
      'rejected SID lookup must not remain poisoned in cachedDefaultUserSidPromise',
    );
    const secondPath = String(
      (secondErr as { path?: unknown; message?: unknown })?.path ?? (secondErr as Error).message,
    );
    assert.ok(
      secondPath.includes('missing-second'),
      `expected retry lookup to target updated SystemRoot, got: ${secondPath}`,
    );
  } finally {
    if (prevSystemRoot === undefined) {
      delete process.env.SystemRoot;
    } else {
      process.env.SystemRoot = prevSystemRoot;
    }
    if (prevWindir === undefined) {
      delete process.env.WINDIR;
    } else {
      process.env.WINDIR = prevWindir;
    }
    rmSync(root, { recursive: true, force: true });
  }
});

test('loadOrCreateProtectedMasterKeyAsync coalesces concurrent first-run callers onto one key and returns isolated Buffers', async () => {
  const root = mkdtempSync(join(tmpdir(), 'hi0-win-concurrent-key-'));
  const vaultDir = join(root, 'vault');
  const keyPath = join(vaultDir, 'provider-secrets.master.key');
  const sim = createSimulatedWin32Runtime({
    useSubprocessDpapi: true,
    forbidSyncExec: true,
  });

  try {
    const [keyA, keyB, keyC] = await Promise.all([
      loadOrCreateProtectedMasterKeyAsync({
        vaultDir,
        masterKeyPath: keyPath,
        legacyEncoding: 'base64',
        runtime: sim.runtime,
      }),
      loadOrCreateProtectedMasterKeyAsync({
        vaultDir,
        masterKeyPath: keyPath,
        legacyEncoding: 'base64',
        runtime: sim.runtime,
      }),
      loadOrCreateProtectedMasterKeyAsync({
        vaultDir,
        masterKeyPath: join(vaultDir, '.', 'provider-secrets.master.key'),
        legacyEncoding: 'base64',
        runtime: sim.runtime,
      }),
    ]);

    assert.equal(keyA.length, 32);
    assert.deepEqual(keyA, keyB);
    assert.deepEqual(keyA, keyC);
    assert.notEqual(keyA, keyB, 'each caller must receive its own Buffer copy');
    assert.notEqual(keyA, keyC, 'each caller must receive its own Buffer copy');
    assert.equal(sim.powershellCalls.length, 1);

    const dirAclIdx = sim.icaclsCalls.findIndex((c) => c.args[0] === vaultDir);
    const fileAclIdx = sim.icaclsCalls.findIndex((c) => c.args[0] === keyPath);
    assert.ok(dirAclIdx >= 0, 'expected directory ACL hardening');
    assert.ok(fileAclIdx > dirAclIdx, 'expected file ACL hardening after directory ACL hardening');

    const expectedSnapshot = Buffer.from(keyA);
    keyA.fill(0);
    assert.deepEqual(keyB, expectedSnapshot);
    assert.deepEqual(keyC, expectedSnapshot);

    const reloaded = await loadOrCreateProtectedMasterKeyAsync({
      vaultDir,
      masterKeyPath: keyPath,
      legacyEncoding: 'base64',
      runtime: sim.runtime,
    });
    assert.deepEqual(reloaded, expectedSnapshot);
    assert.equal(sim.syncCalls.length, 0);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('loadOrCreateProtectedMasterKeyAsync converges on EEXIST winning key and fails closed on invalid winning key', async () => {
  const root = mkdtempSync(join(tmpdir(), 'hi0-win-eexist-key-'));

  try {
    // 1. Another process creates a valid DPAPI-sealed key before exclusive write completes
    const validDir = join(root, 'valid');
    const validKeyPath = join(validDir, 'master.key');
    const dpapi = makeFakeDpapiTransform('eexist-user');
    const winningKey = randomBytes(32);
    const winningContent = `${DPAPI_SEALED_KEY_PREFIX}${dpapi.protect(winningKey).toString('base64')}\n`;
    const baseValidSim = createSimulatedWin32Runtime({ forbidSyncExec: true });
    let injectedWinner = false;
    const racingValidRuntime: WindowsVaultProtectionRuntime = {
      ...baseValidSim.runtime,
      dpapiProtect: (plaintext: Buffer) => {
        if (!injectedWinner) {
          injectedWinner = true;
          writeFileSync(validKeyPath, winningContent, { mode: 0o600 });
        }
        return dpapi.protect(plaintext);
      },
      dpapiUnprotect: (ciphertext: Buffer) => dpapi.unprotect(ciphertext),
    };

    const resolvedKey = await loadOrCreateProtectedMasterKeyAsync({
      vaultDir: validDir,
      masterKeyPath: validKeyPath,
      legacyEncoding: 'base64',
      runtime: racingValidRuntime,
    });
    assert.deepEqual(resolvedKey, winningKey);
    assert.equal(readFileSync(validKeyPath, 'utf8'), winningContent);

    // 2. Another process writes an invalid key before exclusive write -> fail closed with invalid-master-key
    const invalidDir = join(root, 'invalid');
    const invalidKeyPath = join(invalidDir, 'master.key');
    const baseInvalidSim = createSimulatedWin32Runtime({ forbidSyncExec: true });
    const racingInvalidRuntime: WindowsVaultProtectionRuntime = {
      ...baseInvalidSim.runtime,
      dpapiProtect: (plaintext: Buffer) => {
        writeFileSync(invalidKeyPath, 'corrupt-winning-key', { mode: 0o600 });
        return dpapi.protect(plaintext);
      },
      dpapiUnprotect: (ciphertext: Buffer) => dpapi.unprotect(ciphertext),
    };

    await assert.rejects(
      () =>
        loadOrCreateProtectedMasterKeyAsync({
          vaultDir: invalidDir,
          masterKeyPath: invalidKeyPath,
          legacyEncoding: 'base64',
          runtime: racingInvalidRuntime,
        }),
      (err: unknown) =>
        err instanceof WindowsVaultProtectionError && err.operation === 'invalid-master-key',
    );
    assert.equal(readFileSync(invalidKeyPath, 'utf8'), 'corrupt-winning-key');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
