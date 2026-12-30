import { execFileSync } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { win32 } from 'node:path';
import { redactSecretText } from './redaction.js';

export const DPAPI_SEALED_KEY_PREFIX = 'hi0-dpapi-v1:';
const WINDOWS_SYSTEM_SID = 'S-1-5-18';
const DEFAULT_WINDOWS_CMD_TIMEOUT_MS = 15_000;

export interface WindowsVaultProtectionRuntime {
  /** Override `process.platform` for cross-platform unit tests. */
  platform?: NodeJS.Platform;
  /** Override environment variables (e.g. `SystemRoot` / `WINDIR`). */
  env?: NodeJS.ProcessEnv;
  /** Override `execFileSync` for deterministic unit testing of `whoami.exe`, `icacls.exe`, and `powershell.exe`. */
  execFileSync?: typeof execFileSync;
  /** Optional direct DPAPI protect override for fast unit tests. */
  dpapiProtect?: (plaintext: Buffer) => Buffer;
  /** Optional direct DPAPI unprotect override for fast unit tests. */
  dpapiUnprotect?: (ciphertext: Buffer) => Buffer;
  /** Optional timeout override in milliseconds for Windows protection subprocesses. */
  timeoutMs?: number;
}

export class WindowsVaultProtectionError extends Error {
  readonly operation: 'dpapi-protect' | 'dpapi-unprotect' | 'unsupported-platform';

  constructor(
    operation: 'dpapi-protect' | 'dpapi-unprotect' | 'unsupported-platform',
    message: string,
    options?: { cause?: unknown },
  ) {
    super(message, options);
    this.name = 'WindowsVaultProtectionError';
    this.operation = operation;
  }
}

interface ExecSyncErrorLike extends Error {
  code?: string | number | null;
  status?: number | null;
  signal?: NodeJS.Signals | null;
  stderr?: string | Buffer | null;
}

let cachedDefaultUserSid: string | null = null;

function resolvePlatform(runtime?: WindowsVaultProtectionRuntime): NodeJS.Platform {
  return runtime?.platform ?? process.platform;
}

function resolveEnv(runtime?: WindowsVaultProtectionRuntime): NodeJS.ProcessEnv {
  return runtime?.env ?? process.env;
}

function resolveTimeoutMs(runtime?: WindowsVaultProtectionRuntime): number {
  const raw = runtime?.timeoutMs;
  return typeof raw === 'number' && Number.isFinite(raw) && raw > 0
    ? raw
    : DEFAULT_WINDOWS_CMD_TIMEOUT_MS;
}

function resolveSystem32Binary(
  subpaths: string | readonly string[],
  env: NodeJS.ProcessEnv = process.env,
): string {
  const sysRoot = env.SystemRoot?.trim() || env.WINDIR?.trim() || 'C:\\Windows';
  const parts = Array.isArray(subpaths) ? subpaths : [subpaths];
  return win32.join(sysRoot, 'System32', ...parts);
}

function formatSafeSubprocessError(err: unknown, sensitiveValues: readonly string[] = []): string {
  const e = err as ExecSyncErrorLike | undefined;
  const parts: string[] = [];
  if (typeof e?.code === 'string' && e.code) {
    parts.push(`code=${e.code}`);
  }
  if (typeof e?.status === 'number') {
    parts.push(`status=${e.status}`);
  }
  if (typeof e?.signal === 'string' && e.signal) {
    parts.push(`signal=${e.signal}`);
  }
  const rawStderr =
    typeof e?.stderr === 'string'
      ? e.stderr
      : Buffer.isBuffer(e?.stderr)
        ? e.stderr.toString('utf8')
        : '';
  const rawDetail = rawStderr.trim() || (e instanceof Error ? e.message : String(err ?? ''));
  if (rawDetail) {
    let safeDetail = redactSecretText(rawDetail);
    for (const secret of sensitiveValues) {
      if (secret) {
        safeDetail = safeDetail.split(secret).join('[REDACTED]');
      }
    }
    const compact = safeDetail.replace(/\s+/g, ' ').slice(0, 200);
    if (compact) {
      parts.push(`detail=${compact}`);
    }
  }
  return parts.join(', ') || 'unknown error';
}

export function isDpapiSealedMasterKey(raw: string): boolean {
  return raw.trim().startsWith(DPAPI_SEALED_KEY_PREFIX);
}

/**
 * Resolves the current Windows user's SID (e.g. `S-1-5-21-...`) via `whoami.exe /user /fo csv /nh`.
 * Using the SID instead of localized account names ensures non-English Windows installations work reliably.
 */
export function resolveCurrentWindowsUserSid(runtime?: WindowsVaultProtectionRuntime): string {
  const useCache = !runtime?.execFileSync && !runtime?.env;
  if (useCache && cachedDefaultUserSid) {
    return cachedDefaultUserSid;
  }

  const execFn = runtime?.execFileSync ?? execFileSync;
  const env = resolveEnv(runtime);
  const whoamiBin = resolveSystem32Binary('whoami.exe', env);
  const out: string | Buffer = execFn(whoamiBin, ['/user', '/fo', 'csv', '/nh'], {
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
    timeout: resolveTimeoutMs(runtime),
    windowsHide: true,
  });

  const text = Buffer.isBuffer(out) ? out.toString('utf8') : out;
  const match = text.match(/\b(S-1-\d+(?:-\d+)+)\b/);
  if (!match?.[1]) {
    throw new Error('Unable to parse current Windows user SID from whoami.exe output.');
  }

  if (useCache) {
    cachedDefaultUserSid = match[1];
  }
  return match[1];
}

function applyWindowsOwnerOnlyAcl(
  targetPath: string,
  isDirectory: boolean,
  runtime?: WindowsVaultProtectionRuntime,
): void {
  const execFn = runtime?.execFileSync ?? execFileSync;
  const env = resolveEnv(runtime);
  const userSid = resolveCurrentWindowsUserSid(runtime);
  const icaclsBin = resolveSystem32Binary('icacls.exe', env);
  const permSuffix = isDirectory ? ':(OI)(CI)F' : ':F';

  const args = [targetPath, '/inheritance:r', '/grant:r', `*${WINDOWS_SYSTEM_SID}${permSuffix}`];
  if (userSid !== WINDOWS_SYSTEM_SID) {
    args.push(`*${userSid}${permSuffix}`);
  }

  execFn(icaclsBin, args, {
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
    timeout: resolveTimeoutMs(runtime),
    windowsHide: true,
  });
}

function hardenVaultPath(
  targetPath: string,
  isDirectory: boolean,
  runtime?: WindowsVaultProtectionRuntime,
): void {
  const platform = resolvePlatform(runtime);
  if (platform === 'win32') {
    try {
      applyWindowsOwnerOnlyAcl(targetPath, isDirectory, runtime);
    } catch (err) {
      console.warn(
        `[windows-vault-protection] Failed to apply owner-only NTFS ACL (${formatSafeSubprocessError(err)})`,
      );
    }
    return;
  }

  try {
    chmodSync(targetPath, isDirectory ? 0o700 : 0o600);
  } catch {
    // Best-effort POSIX permission hardening
  }
}

export function hardenVaultDirectory(
  dirPath: string,
  runtime?: WindowsVaultProtectionRuntime,
): void {
  hardenVaultPath(dirPath, true, runtime);
}

export function hardenVaultFile(
  filePath: string,
  runtime?: WindowsVaultProtectionRuntime,
): void {
  hardenVaultPath(filePath, false, runtime);
}

export function writeAtomicSecure(
  filePath: string,
  data: string | Buffer,
  runtime?: WindowsVaultProtectionRuntime,
): void {
  const tmpPath = `${filePath}.${process.pid}.${randomBytes(6).toString('hex')}.tmp`;
  try {
    writeFileSync(tmpPath, data, { mode: 0o600 });
    hardenVaultFile(tmpPath, runtime);
    renameSync(tmpPath, filePath);
    hardenVaultFile(filePath, runtime);
  } catch (err) {
    try {
      rmSync(tmpPath, { force: true });
    } catch {
      // Ignore cleanup errors
    }
    throw err;
  }
}

function buildDpapiPowerShellScript(action: 'protect' | 'unprotect'): string {
  const methodCall = action === 'protect' ? 'Protect' : 'Unprotect';
  // Uses CryptProtectData / CryptUnprotectData directly with CRYPTPROTECT_UI_FORBIDDEN (0x1)
  // in CurrentUser scope (matching apps/win-shell/src/win32.rs).
  // Input is read exclusively from stdin (base64) and output written exclusively to stdout (base64).
  return [
    "$ErrorActionPreference = 'Stop'",
    '$cs = @"',
    'using System;',
    'using System.Runtime.InteropServices;',
    'public static class Hi0WinDpapi {',
    '  private const int CRYPTPROTECT_UI_FORBIDDEN = 0x1;',
    '  [StructLayout(LayoutKind.Sequential)]',
    '  private struct DATA_BLOB {',
    '    public int cbData;',
    '    public IntPtr pbData;',
    '  }',
    '  [DllImport("crypt32.dll", SetLastError = true, CharSet = CharSet.Unicode)]',
    '  private static extern bool CryptProtectData(',
    '    ref DATA_BLOB pDataIn,',
    '    string szDataDescr,',
    '    IntPtr pOptionalEntropy,',
    '    IntPtr pvReserved,',
    '    IntPtr pPromptStruct,',
    '    int dwFlags,',
    '    out DATA_BLOB pDataOut);',
    '  [DllImport("crypt32.dll", SetLastError = true, CharSet = CharSet.Unicode)]',
    '  private static extern bool CryptUnprotectData(',
    '    ref DATA_BLOB pDataIn,',
    '    IntPtr ppszDataDescr,',
    '    IntPtr pOptionalEntropy,',
    '    IntPtr pvReserved,',
    '    IntPtr pPromptStruct,',
    '    int dwFlags,',
    '    out DATA_BLOB pDataOut);',
    '  [DllImport("kernel32.dll", SetLastError = true)]',
    '  private static extern IntPtr LocalFree(IntPtr hMem);',
    '  public static byte[] Protect(byte[] plaintext) {',
    '    DATA_BLOB inBlob = new DATA_BLOB();',
    '    DATA_BLOB outBlob = new DATA_BLOB();',
    '    try {',
    '      inBlob.cbData = plaintext.Length;',
    '      inBlob.pbData = Marshal.AllocHGlobal(plaintext.Length);',
    '      Marshal.Copy(plaintext, 0, inBlob.pbData, plaintext.Length);',
    '      if (!CryptProtectData(ref inBlob, null, IntPtr.Zero, IntPtr.Zero, IntPtr.Zero, CRYPTPROTECT_UI_FORBIDDEN, out outBlob) || outBlob.pbData == IntPtr.Zero) {',
    '        throw new InvalidOperationException("CryptProtectData failed (error " + Marshal.GetLastWin32Error() + ")");',
    '      }',
    '      byte[] result = new byte[outBlob.cbData];',
    '      Marshal.Copy(outBlob.pbData, result, 0, outBlob.cbData);',
    '      return result;',
    '    } finally {',
    '      if (inBlob.pbData != IntPtr.Zero) { Marshal.FreeHGlobal(inBlob.pbData); }',
    '      if (outBlob.pbData != IntPtr.Zero) { LocalFree(outBlob.pbData); }',
    '    }',
    '  }',
    '  public static byte[] Unprotect(byte[] ciphertext) {',
    '    DATA_BLOB inBlob = new DATA_BLOB();',
    '    DATA_BLOB outBlob = new DATA_BLOB();',
    '    try {',
    '      inBlob.cbData = ciphertext.Length;',
    '      inBlob.pbData = Marshal.AllocHGlobal(ciphertext.Length);',
    '      Marshal.Copy(ciphertext, 0, inBlob.pbData, ciphertext.Length);',
    '      if (!CryptUnprotectData(ref inBlob, IntPtr.Zero, IntPtr.Zero, IntPtr.Zero, IntPtr.Zero, CRYPTPROTECT_UI_FORBIDDEN, out outBlob) || outBlob.pbData == IntPtr.Zero) {',
    '        throw new InvalidOperationException("CryptUnprotectData failed (error " + Marshal.GetLastWin32Error() + ")");',
    '      }',
    '      byte[] result = new byte[outBlob.cbData];',
    '      Marshal.Copy(outBlob.pbData, result, 0, outBlob.cbData);',
    '      return result;',
    '    } finally {',
    '      if (inBlob.pbData != IntPtr.Zero) { Marshal.FreeHGlobal(inBlob.pbData); }',
    '      if (outBlob.pbData != IntPtr.Zero) { LocalFree(outBlob.pbData); }',
    '    }',
    '  }',
    '}',
    '"@',
    'Add-Type -TypeDefinition $cs -Language CSharp',
    '$inputB64 = [Console]::In.ReadToEnd().Trim()',
    'if ([string]::IsNullOrEmpty($inputB64)) { throw "Empty DPAPI input" }',
    '$inputBytes = [Convert]::FromBase64String($inputB64)',
    `$outputBytes = [Hi0WinDpapi]::${methodCall}($inputBytes)`,
    '[Console]::Out.Write([Convert]::ToBase64String($outputBytes))',
  ].join('\n');
}

function parseDpapiBase64Output(
  action: 'protect' | 'unprotect',
  stdout: string | Buffer,
): Buffer {
  const outB64 = (Buffer.isBuffer(stdout) ? stdout.toString('utf8') : stdout).trim();
  if (!outB64) {
    throw new Error(`Windows DPAPI ${action} produced empty output.`);
  }
  if (outB64.length % 4 !== 0 || !/^[A-Za-z0-9+/]+={0,2}$/.test(outB64)) {
    throw new Error(`Windows DPAPI ${action} produced invalid base64 output.`);
  }
  const decoded = Buffer.from(outB64, 'base64');
  if (decoded.length === 0) {
    throw new Error(`Windows DPAPI ${action} produced invalid base64 output.`);
  }
  return decoded;
}

function invokeNativeDpapiHelper(
  action: 'protect' | 'unprotect',
  inputB64: string,
  helperPath: string,
  execFn: typeof execFileSync,
  runtime?: WindowsVaultProtectionRuntime,
): Buffer {
  // Pass `--stdin` as argv[3] so older `Hi0.exe` binaries (which require `cli_args.len() >= 4`
  // before entering `try_handle_vault_cli`) exit cleanly with status 1 instead of launching GUI.
  const stdout: string | Buffer = execFn(
    helperPath,
    ['--hi0-vault', action, '--stdin'],
    {
      input: inputB64,
      encoding: 'utf8',
      stdio: ['pipe', 'pipe', 'pipe'],
      timeout: resolveTimeoutMs(runtime),
      windowsHide: true,
    },
  );
  return parseDpapiBase64Output(action, stdout);
}

function invokeWindowsDpapi(
  action: 'protect' | 'unprotect',
  inputBytes: Buffer,
  runtime?: WindowsVaultProtectionRuntime,
): Buffer {
  const inputB64 = inputBytes.toString('base64');
  const sensitiveValues = [inputB64, inputBytes.toString('hex')];

  try {
    if (action === 'protect' && runtime?.dpapiProtect) {
      const out = runtime.dpapiProtect(Buffer.from(inputBytes));
      if (!Buffer.isBuffer(out) || out.length === 0) {
        throw new Error('DPAPI protect returned empty ciphertext.');
      }
      return out;
    }
    if (action === 'unprotect' && runtime?.dpapiUnprotect) {
      const out = runtime.dpapiUnprotect(Buffer.from(inputBytes));
      if (!Buffer.isBuffer(out) || out.length === 0) {
        throw new Error('DPAPI unprotect returned empty plaintext.');
      }
      return out;
    }

    const execFn = runtime?.execFileSync ?? execFileSync;
    const env = resolveEnv(runtime);
    const helperPath = env.HI0_SECRET_VAULT_HELPER?.trim() || '';
    let nativeHelperErrDetail: string | null = null;

    if (helperPath && (runtime?.execFileSync || existsSync(helperPath))) {
      try {
        return invokeNativeDpapiHelper(action, inputB64, helperPath, execFn, runtime);
      } catch (nativeErr) {
        // Fall back to PowerShell if an older Hi0.exe lacks `protect`/`unprotect` or fails.
        nativeHelperErrDetail = formatSafeSubprocessError(nativeErr, sensitiveValues);
      }
    }

    try {
      const powershellBin = resolveSystem32Binary(
        ['WindowsPowerShell', 'v1.0', 'powershell.exe'],
        env,
      );
      const script = buildDpapiPowerShellScript(action);
      const stdout: string | Buffer = execFn(
        powershellBin,
        ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', script],
        {
          input: inputB64,
          encoding: 'utf8',
          stdio: ['pipe', 'pipe', 'pipe'],
          timeout: resolveTimeoutMs(runtime),
          windowsHide: true,
        },
      );

      return parseDpapiBase64Output(action, stdout);
    } catch (psErr) {
      if (nativeHelperErrDetail) {
        const psDetail = formatSafeSubprocessError(psErr, sensitiveValues);
        const op = action === 'protect' ? 'dpapi-protect' : 'dpapi-unprotect';
        throw new WindowsVaultProtectionError(
          op,
          `Windows DPAPI ${action} failed for vault master key (native helper: ${nativeHelperErrDetail}; powershell fallback: ${psDetail}). Refusing to fall back to plaintext key storage.`,
          { cause: psErr },
        );
      }
      throw psErr;
    }
  } catch (err) {
    if (err instanceof WindowsVaultProtectionError) {
      throw err;
    }
    const op = action === 'protect' ? 'dpapi-protect' : 'dpapi-unprotect';
    const detail = formatSafeSubprocessError(err, sensitiveValues);
    throw new WindowsVaultProtectionError(
      op,
      `Windows DPAPI ${action} failed for vault master key (${detail}). Refusing to fall back to plaintext key storage.`,
      { cause: err },
    );
  }
}

export function protectWithWindowsDpapi(
  plaintext: Buffer,
  runtime?: WindowsVaultProtectionRuntime,
): Buffer {
  return invokeWindowsDpapi('protect', plaintext, runtime);
}

export function unprotectWithWindowsDpapi(
  ciphertext: Buffer,
  runtime?: WindowsVaultProtectionRuntime,
): Buffer {
  return invokeWindowsDpapi('unprotect', ciphertext, runtime);
}

function decodeLegacyMasterKey(raw: string, legacyEncoding: 'base64' | 'hex'): Buffer | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;
  if (legacyEncoding === 'base64') {
    const decoded = Buffer.from(trimmed, 'base64');
    return decoded.length === 32 ? decoded : null;
  }
  if (trimmed.length >= 32) {
    if (/^[0-9a-fA-F]{64}$/.test(trimmed)) {
      return Buffer.from(trimmed, 'hex');
    }
    return createHash('sha256').update(trimmed, 'utf8').digest();
  }
  return null;
}

function formatLegacyMasterKey(key: Buffer, legacyEncoding: 'base64' | 'hex'): string {
  return legacyEncoding === 'hex' ? `${key.toString('hex')}\n` : key.toString('base64');
}

function formatDpapiSealedMasterKey(key: Buffer, runtime?: WindowsVaultProtectionRuntime): string {
  const sealed = protectWithWindowsDpapi(key, runtime);
  return `${DPAPI_SEALED_KEY_PREFIX}${sealed.toString('base64')}\n`;
}

export interface LoadOrCreateProtectedMasterKeyOptions {
  vaultDir: string;
  masterKeyPath: string;
  legacyEncoding: 'base64' | 'hex';
  runtime?: WindowsVaultProtectionRuntime;
}

/**
 * Loads or creates a 32-byte vault master key on disk.
 *
 * - On Windows (`win32`):
 *   - Applies owner-only NTFS ACLs (`SYSTEM` + current user SID) to the vault directory and key file.
 *   - Seals new master keys with DPAPI (`CryptProtectData` + `CRYPTPROTECT_UI_FORBIDDEN`, CurrentUser scope)
 *     in `hi0-dpapi-v1:<base64>` format.
 *   - Automatically migrates legacy plaintext base64/hex master keys in place to DPAPI-sealed format atomically.
 *   - Fails closed with `WindowsVaultProtectionError` if DPAPI sealing or unsealing fails.
 * - On non-Windows (POSIX):
 *   - Preserves existing `0o700` / `0o600` plaintext keyfile behavior unchanged.
 */
export function loadOrCreateProtectedMasterKey(
  options: LoadOrCreateProtectedMasterKeyOptions,
): Buffer {
  const { vaultDir, masterKeyPath, legacyEncoding, runtime } = options;
  const platform = resolvePlatform(runtime);

  mkdirSync(vaultDir, { recursive: true, mode: 0o700 });
  hardenVaultDirectory(vaultDir, runtime);

  if (existsSync(masterKeyPath)) {
    hardenVaultFile(masterKeyPath, runtime);
    const raw = readFileSync(masterKeyPath, 'utf8').trim();

    if (isDpapiSealedMasterKey(raw)) {
      if (platform !== 'win32') {
        throw new WindowsVaultProtectionError(
          'unsupported-platform',
          'Vault master key is sealed with Windows DPAPI and cannot be decrypted on this platform. Set HI0_VAULT_MASTER_KEY if roaming across platforms.',
        );
      }
      const b64Ciphertext = raw.slice(DPAPI_SEALED_KEY_PREFIX.length).trim();
      if (!b64Ciphertext) {
        throw new WindowsVaultProtectionError(
          'dpapi-unprotect',
          'Vault master key file contains an empty DPAPI payload.',
        );
      }
      const ciphertext = Buffer.from(b64Ciphertext, 'base64');
      if (ciphertext.length === 0) {
        throw new WindowsVaultProtectionError(
          'dpapi-unprotect',
          'Vault master key file contains an invalid base64 DPAPI payload.',
        );
      }
      const unsealed = unprotectWithWindowsDpapi(ciphertext, runtime);
      if (unsealed.length !== 32) {
        throw new WindowsVaultProtectionError(
          'dpapi-unprotect',
          `Windows DPAPI unprotect returned an unexpected master key length (${unsealed.length} bytes).`,
        );
      }
      return unsealed;
    }

    const legacyKey = decodeLegacyMasterKey(raw, legacyEncoding);
    if (legacyKey) {
      if (platform === 'win32') {
        // Migrate legacy plaintext master key in place to DPAPI-sealed format atomically.
        const sealedContent = formatDpapiSealedMasterKey(legacyKey, runtime);
        writeAtomicSecure(masterKeyPath, sealedContent, runtime);
      }
      return legacyKey;
    }
  }

  const fresh = randomBytes(32);
  if (platform === 'win32') {
    const sealedContent = formatDpapiSealedMasterKey(fresh, runtime);
    writeAtomicSecure(masterKeyPath, sealedContent, runtime);
    return fresh;
  }

  writeAtomicSecure(masterKeyPath, formatLegacyMasterKey(fresh, legacyEncoding), runtime);
  return fresh;
}
