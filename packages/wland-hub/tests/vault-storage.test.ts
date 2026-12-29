import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { GeminiKeyVault } from '../src/gemini-key-vault.js';
import {
  Base64MasterKeyLoader,
  resolveNativeBackend,
  sealAesGcmBox,
  unsealAesGcmBox,
} from '../src/vault-storage.js';
import {
  DPAPI_SEALED_KEY_PREFIX,
  WindowsVaultProtectionError,
  type WindowsVaultProtectionRuntime,
  writeAtomicSecure,
} from '../src/windows-vault-protection.js';

test('sealAesGcmBox and unsealAesGcmBox round-trip with and without AAD and reject tampering', () => {
  const key = randomBytes(32);
  const aad = Buffer.from('hi0-test-aad:v1', 'utf8');

  const boxWithAad = sealAesGcmBox('secret-with-aad', key, aad);
  assert.equal(boxWithAad.alg, 'aes-256-gcm');
  assert.equal(unsealAesGcmBox(boxWithAad, key, aad), 'secret-with-aad');
  assert.throws(() => unsealAesGcmBox(boxWithAad, key, Buffer.from('wrong-aad', 'utf8')));
  assert.throws(() => unsealAesGcmBox(boxWithAad, key));

  const boxWithoutAad = sealAesGcmBox('secret-no-aad', key);
  assert.equal(unsealAesGcmBox(boxWithoutAad, key), 'secret-no-aad');
  assert.throws(() => unsealAesGcmBox(boxWithoutAad, randomBytes(32)));
});

test('writeAtomicSecure writes 0o600 files and cleans up temporary files when rename fails', () => {
  const root = mkdtempSync(join(tmpdir(), 'hi0-vault-storage-atomic-'));
  try {
    const filePath = join(root, 'secret.json');
    writeAtomicSecure(filePath, '{"ok":true}\n');
    assert.equal(existsSync(filePath), true);
    if (process.platform !== 'win32') {
      assert.equal(statSync(filePath).mode & 0o777, 0o600);
    }

    // Creating a directory at the target path forces renameSync to fail on POSIX and Windows.
    const blockingDir = join(root, 'blocking-target');
    mkdirSync(blockingDir, { mode: 0o700 });
    assert.throws(() => writeAtomicSecure(blockingDir, 'should-fail'));

    const leftoverTmps = readdirSync(root).filter((name) => name.endsWith('.tmp'));
    assert.deepEqual(leftoverTmps, [], 'writeAtomicSecure must clean up .tmp files on error');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('Base64MasterKeyLoader and GeminiKeyVault enforce 0o700/0o600 permissions and clean up temp files on write error', () => {
  const root = mkdtempSync(join(tmpdir(), 'hi0-vault-storage-hardening-'));
  try {
    const vaultDir = join(root, 'vault');
    const masterKeyPath = join(vaultDir, 'gemini-key.master.key');
    mkdirSync(vaultDir, { recursive: true, mode: 0o755 });
    writeFileSync(masterKeyPath, randomBytes(32).toString('base64'), { mode: 0o644 });
    if (process.platform !== 'win32') {
      chmodSync(vaultDir, 0o755);
      chmodSync(masterKeyPath, 0o644);
    }

    const loader = new Base64MasterKeyLoader({ vaultDir, masterKeyPath });
    const key = loader.getOrCreate();
    assert.equal(key.length, 32);

    if (process.platform !== 'win32') {
      assert.equal(statSync(vaultDir).mode & 0o777, 0o700);
      assert.equal(statSync(masterKeyPath).mode & 0o777, 0o600);
    }

    // Verify GeminiKeyVault enforces permissions via shared loader and cleans up temp files on envelope write error
    const geminiRoot = join(root, 'gemini-data');
    const geminiVaultDir = join(geminiRoot, 'vault');
    const geminiMasterKey = join(geminiVaultDir, 'gemini-key.master.key');
    const geminiEnvelopeDir = join(geminiVaultDir, 'gemini-key.enc.json');
    mkdirSync(geminiVaultDir, { recursive: true, mode: 0o755 });
    writeFileSync(geminiMasterKey, randomBytes(32).toString('base64'), { mode: 0o644 });
    mkdirSync(geminiEnvelopeDir, { mode: 0o700 });
    if (process.platform !== 'win32') {
      chmodSync(geminiVaultDir, 0o755);
      chmodSync(geminiMasterKey, 0o644);
    }

    const vault = new GeminiKeyVault({ baseDataDir: geminiRoot });
    assert.throws(() => vault.setKey('AIzaSyHardeningTestKey1234567890'), {
      name: 'GeminiVaultError',
      code: 'VAULT_WRITE_FAILED',
    });

    if (process.platform !== 'win32') {
      assert.equal(statSync(geminiVaultDir).mode & 0o777, 0o700);
      assert.equal(statSync(geminiMasterKey).mode & 0o777, 0o600);
    }
    const leftoverTmps = readdirSync(geminiVaultDir).filter((name) => name.endsWith('.tmp'));
    assert.deepEqual(
      leftoverTmps,
      [],
      'GeminiKeyVault must clean up temporary files when envelope write fails',
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('resolveNativeBackend respects explicit backend, env override, and platform default', () => {
  const prevEnv = process.env.HI0_SECRET_VAULT_BACKEND;
  try {
    assert.equal(resolveNativeBackend('windows-dpapi'), 'windows-dpapi');
    assert.equal(resolveNativeBackend('macos-keychain'), 'macos-keychain');

    process.env.HI0_SECRET_VAULT_BACKEND = 'windows-dpapi';
    assert.equal(resolveNativeBackend(), 'windows-dpapi');

    process.env.HI0_SECRET_VAULT_BACKEND = 'macos-keychain';
    assert.equal(resolveNativeBackend(), 'macos-keychain');

    delete process.env.HI0_SECRET_VAULT_BACKEND;
    assert.equal(
      resolveNativeBackend(),
      process.platform === 'win32' ? 'windows-dpapi' : 'macos-keychain',
    );
  } finally {
    if (prevEnv === undefined) {
      delete process.env.HI0_SECRET_VAULT_BACKEND;
    } else {
      process.env.HI0_SECRET_VAULT_BACKEND = prevEnv;
    }
  }
});

test('Base64MasterKeyLoader delegates Windows DPAPI sealing, NTFS ACLs, and fail-closed errors to windows-vault-protection', () => {
  const root = mkdtempSync(join(tmpdir(), 'hi0-vault-storage-win-dpapi-'));
  const prevMasterEnv = process.env.HI0_VAULT_MASTER_KEY;
  delete process.env.HI0_VAULT_MASTER_KEY;
  try {
    const vaultDir = join(root, 'vault');
    const masterKeyPath = join(vaultDir, 'provider-secrets.master.key');
    const aclCalls: string[][] = [];
    const xorTag = 0x5a;
    const mockRuntime: WindowsVaultProtectionRuntime = {
      platform: 'win32',
      execFileSync: ((file: string, args?: readonly string[]) => {
        if (file.toLowerCase().endsWith('whoami.exe')) {
          return '"DESKTOP\\\\tester","S-1-5-21-1000-2000-3000-1001"\r\n';
        }
        if (file.toLowerCase().endsWith('icacls.exe')) {
          aclCalls.push([...(args ?? [])]);
          return 'processed file\r\n';
        }
        throw new Error(`Unexpected subprocess: ${file}`);
      }) as WindowsVaultProtectionRuntime['execFileSync'],
      dpapiProtect: (plain) => Buffer.from(plain.map((b) => b ^ xorTag)),
      dpapiUnprotect: (cipher) => Buffer.from(cipher.map((b) => b ^ xorTag)),
    };

    // 1. Fresh key creation seals with DPAPI and hardens vault dir + keyfile with owner-only NTFS ACLs.
    const loader1 = new Base64MasterKeyLoader({
      vaultDir,
      masterKeyPath,
      vaultProtection: mockRuntime,
    });
    const createdKey = loader1.getOrCreate();
    assert.equal(createdKey.length, 32);
    const onDisk = readFileSync(masterKeyPath, 'utf8').trim();
    assert.equal(onDisk.startsWith(DPAPI_SEALED_KEY_PREFIX), true);
    assert.ok(
      aclCalls.some((args) => args[0] === vaultDir && args.includes('/inheritance:r')),
      'vault directory must receive owner-only NTFS ACL',
    );
    assert.ok(
      aclCalls.some((args) => args[0] === masterKeyPath && args.includes('/inheritance:r')),
      'master key file must receive owner-only NTFS ACL',
    );

    // 2. Subsequent load unseals the exact same 32-byte key via DPAPI.
    const loader2 = new Base64MasterKeyLoader({
      vaultDir,
      masterKeyPath,
      vaultProtection: mockRuntime,
    });
    assert.deepEqual(loader2.getOrCreate(), createdKey);

    // 3. DPAPI failure fails closed with WindowsVaultProtectionError and never writes a plaintext key.
    const failDir = join(root, 'fail-vault');
    const failKeyPath = join(failDir, 'fail.master.key');
    const failingLoader = new Base64MasterKeyLoader({
      vaultDir: failDir,
      masterKeyPath: failKeyPath,
      vaultProtection: {
        ...mockRuntime,
        dpapiProtect: () => {
          throw new Error('CryptProtectData failed');
        },
      },
    });
    assert.throws(() => failingLoader.getOrCreate(), WindowsVaultProtectionError);
    assert.equal(existsSync(failKeyPath), false);
  } finally {
    if (prevMasterEnv === undefined) {
      delete process.env.HI0_VAULT_MASTER_KEY;
    } else {
      process.env.HI0_VAULT_MASTER_KEY = prevMasterEnv;
    }
    rmSync(root, { recursive: true, force: true });
  }
});
