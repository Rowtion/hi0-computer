import { execFile, execFileSync } from 'node:child_process';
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
import { chmod, mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { resolveWindowsSystem32Path } from './platform.js';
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
  /** Override `execFile` for deterministic async unit testing of `whoami.exe`, `icacls.exe`, and `powershell.exe`. */
  execFile?: typeof execFile;
  /** Optional direct DPAPI protect override for fast unit tests. */
  dpapiProtect?: (plaintext: Buffer) => Buffer;
  /** Optional direct DPAPI unprotect override for fast unit tests. */
  dpapiUnprotect?: (ciphertext: Buffer) => Buffer;
  /** Optional timeout override in milliseconds for Windows protection subprocesses. */
  timeoutMs?: number;
}

type WindowsVaultProtectionOperation =
  | 'dpapi-protect'
  | 'dpapi-unprotect'
  | 'unsupported-platform'
  | 'invalid-master-key';

export class WindowsVaultProtectionError extends Error {
  readonly operation: WindowsVaultProtectionOperation;

  constructor(
    operation: WindowsVaultProtectionOperation,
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
let cachedDefaultUserSidPromise: Promise<string> | null = null;
const hardenedDefaultVaultDirs = new Set<string>();
const hardenedRuntimeVaultDirs = new WeakMap<WindowsVaultProtectionRuntime, Set<string>>();
const inFlightMasterKeyLoads = new Map<string, Promise<Buffer>>();

function isDefaultCacheableRuntime(runtime?: WindowsVaultProtectionRuntime): boolean {
  return !runtime?.execFileSync && !runtime?.execFile && !runtime?.env;
}

function getHardenedVaultDirCache(runtime?: WindowsVaultProtectionRuntime): Set<string> {
  if (!runtime || isDefaultCacheableRuntime(runtime)) {
    return hardenedDefaultVaultDirs;
  }
  let cache = hardenedRuntimeVaultDirs.get(runtime);
  if (!cache) {
    cache = new Set<string>();
    hardenedRuntimeVaultDirs.set(runtime, cache);
  }
  return cache;
}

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

function formatSafeSubprocessError(err: unknown, sensitiveValues: readonly string[] = []): string {
  const e = err as ExecSyncErrorLike | undefined;
  const parts: string[] = [];
  if (typeof e?.code === 'string' && e.code) {
    parts.push(`code=${e.code}`);
  }
  if (typeof e?.status === 'number') {
    parts.push(`status=${e.status}`);
  } else if (typeof e?.code === 'number') {
    parts.push(`status=${e.code}`);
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

function runExecFileAsync(
  file: string,
  args: readonly string[],
  runtime?: WindowsVaultProtectionRuntime,
  stdinInput?: string,
): Promise<string> {
  if (!runtime?.execFile && runtime?.execFileSync) {
    return Promise.resolve().then(() => {
      const out: string | Buffer = runtime.execFileSync!(file, args, {
        ...(stdinInput !== undefined ? { input: stdinInput } : {}),
        encoding: 'utf8',
        stdio: [stdinInput !== undefined ? 'pipe' : 'ignore', 'pipe', 'pipe'],
        timeout: resolveTimeoutMs(runtime),
        windowsHide: true,
      });
      return Buffer.isBuffer(out) ? out.toString('utf8') : out;
    });
  }

  const execFn = runtime?.execFile ?? execFile;
  return new Promise<string>((resolvePromise, rejectPromise) => {
    const child = execFn(
      file,
      [...args],
      {
        encoding: 'utf8',
        timeout: resolveTimeoutMs(runtime),
        windowsHide: true,
      },
      (err, stdout, stderr) => {
        if (err) {
          const errLike = err as ExecSyncErrorLike;
          if (!errLike.stderr && stderr) {
            errLike.stderr = stderr;
          }
          rejectPromise(err);
          return;
        }
        resolvePromise(Buffer.isBuffer(stdout) ? stdout.toString('utf8') : stdout);
      },
    );

    if (child?.stdin) {
      child.stdin.on('error', () => {
        // Ignore EPIPE when child exits before consuming stdin
      });
      if (stdinInput !== undefined) {
        child.stdin.end(stdinInput, 'utf8');
      } else {
        child.stdin.end();
      }
    }
  });
}

function parseWindowsUserSid(out: string | Buffer): string {
  const text = Buffer.isBuffer(out) ? out.toString('utf8') : out;
  const match = text.match(/\b(S-1-\d+(?:-\d+)+)\b/);
  if (!match?.[1]) {
    throw new Error('Unable to parse current Windows user SID from whoami.exe output.');
  }
  return match[1];
}

/**
 * Resolves the current Windows user's SID (e.g. `S-1-5-21-...`) via `whoami.exe /user /fo csv /nh`.
 * Using the SID instead of localized account names ensures non-English Windows installations work reliably.
 */
export function resolveCurrentWindowsUserSid(runtime?: WindowsVaultProtectionRuntime): string {
  const useCache = isDefaultCacheableRuntime(runtime);
  if (useCache && cachedDefaultUserSid) {
    return cachedDefaultUserSid;
  }

  const execFn = runtime?.execFileSync ?? execFileSync;
  const env = resolveEnv(runtime);
  const whoamiBin = resolveWindowsSystem32Path('whoami.exe', env);
  const out: string | Buffer = execFn(whoamiBin, ['/user', '/fo', 'csv', '/nh'], {
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
    timeout: resolveTimeoutMs(runtime),
    windowsHide: true,
  });

  const sid = parseWindowsUserSid(out);
  if (useCache) {
    cachedDefaultUserSid = sid;
  }
  return sid;
}

/**
 * Non-blocking counterpart to `resolveCurrentWindowsUserSid()` using `execFile`.
 * Coalesces concurrent lookups against the process-wide SID cache when using default runtime.
 */
export async function resolveCurrentWindowsUserSidAsync(
  runtime?: WindowsVaultProtectionRuntime,
): Promise<string> {
  const useCache = isDefaultCacheableRuntime(runtime);
  if (useCache && cachedDefaultUserSid) {
    return cachedDefaultUserSid;
  }
  if (useCache && cachedDefaultUserSidPromise) {
    return cachedDefaultUserSidPromise;
  }

  const env = resolveEnv(runtime);
  const whoamiBin = resolveWindowsSystem32Path('whoami.exe', env);
  const lookup = runExecFileAsync(whoamiBin, ['/user', '/fo', 'csv', '/nh'], runtime).then(
    (out) => {
      const sid = parseWindowsUserSid(out);
      if (useCache) {
        cachedDefaultUserSid = sid;
      }
      return sid;
    },
  );

  if (useCache) {
    const tracked = lookup.finally(() => {
      if (cachedDefaultUserSidPromise === tracked) {
        cachedDefaultUserSidPromise = null;
      }
    });
    cachedDefaultUserSidPromise = tracked;
    return tracked;
  }

  return lookup;
}

function buildIcaclsArgs(targetPath: string, isDirectory: boolean, userSid: string): string[] {
  const permSuffix = isDirectory ? ':(OI)(CI)F' : ':F';
  const args = [targetPath, '/inheritance:r', '/grant:r', `*${WINDOWS_SYSTEM_SID}${permSuffix}`];
  if (userSid !== WINDOWS_SYSTEM_SID) {
    args.push('/grant:r', `*${userSid}${permSuffix}`);
  }
  return args;
}

function applyWindowsOwnerOnlyAcl(
  targetPath: string,
  isDirectory: boolean,
  runtime?: WindowsVaultProtectionRuntime,
): void {
  const execFn = runtime?.execFileSync ?? execFileSync;
  const env = resolveEnv(runtime);
  const userSid = resolveCurrentWindowsUserSid(runtime);
  const icaclsBin = resolveWindowsSystem32Path('icacls.exe', env);
  const args = buildIcaclsArgs(targetPath, isDirectory, userSid);

  execFn(icaclsBin, args, {
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
    timeout: resolveTimeoutMs(runtime),
    windowsHide: true,
  });
}

async function applyWindowsOwnerOnlyAclAsync(
  targetPath: string,
  isDirectory: boolean,
  runtime?: WindowsVaultProtectionRuntime,
): Promise<void> {
  const env = resolveEnv(runtime);
  const userSid = await resolveCurrentWindowsUserSidAsync(runtime);
  const icaclsBin = resolveWindowsSystem32Path('icacls.exe', env);
  const args = buildIcaclsArgs(targetPath, isDirectory, userSid);
  await runExecFileAsync(icaclsBin, args, runtime);
}

function hardenVaultPath(
  targetPath: string,
  isDirectory: boolean,
  runtime?: WindowsVaultProtectionRuntime,
): void {
  const platform = resolvePlatform(runtime);
  if (platform === 'win32') {
    const dirCache = isDirectory ? getHardenedVaultDirCache(runtime) : null;
    const normalizedDir = dirCache ? resolve(targetPath) : null;
    if (dirCache && normalizedDir && dirCache.has(normalizedDir)) {
      return;
    }
    try {
      applyWindowsOwnerOnlyAcl(targetPath, isDirectory, runtime);
      if (dirCache && normalizedDir) {
        dirCache.add(normalizedDir);
      }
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

async function hardenVaultPathAsync(
  targetPath: string,
  isDirectory: boolean,
  runtime?: WindowsVaultProtectionRuntime,
): Promise<void> {
  const platform = resolvePlatform(runtime);
  if (platform === 'win32') {
    const dirCache = isDirectory ? getHardenedVaultDirCache(runtime) : null;
    const normalizedDir = dirCache ? resolve(targetPath) : null;
    if (dirCache && normalizedDir && dirCache.has(normalizedDir)) {
      return;
    }
    try {
      await applyWindowsOwnerOnlyAclAsync(targetPath, isDirectory, runtime);
      if (dirCache && normalizedDir) {
        dirCache.add(normalizedDir);
      }
    } catch (err) {
      console.warn(
        `[windows-vault-protection] Failed to apply owner-only NTFS ACL (${formatSafeSubprocessError(err)})`,
      );
    }
    return;
  }

  try {
    await chmod(targetPath, isDirectory ? 0o700 : 0o600);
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

export async function hardenVaultDirectoryAsync(
  dirPath: string,
  runtime?: WindowsVaultProtectionRuntime,
): Promise<void> {
  await hardenVaultPathAsync(dirPath, true, runtime);
}

export function hardenVaultFile(
  filePath: string,
  runtime?: WindowsVaultProtectionRuntime,
): void {
  hardenVaultPath(filePath, false, runtime);
}

export async function hardenVaultFileAsync(
  filePath: string,
  runtime?: WindowsVaultProtectionRuntime,
): Promise<void> {
  await hardenVaultPathAsync(filePath, false, runtime);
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
    // Same-volume NTFS renames preserve the explicit ACL applied to tmpPath.
    renameSync(tmpPath, filePath);
  } catch (err) {
    try {
      rmSync(tmpPath, { force: true });
    } catch {
      // Ignore cleanup errors
    }
    throw err;
  }
}

export async function writeAtomicSecureAsync(
  filePath: string,
  data: string | Buffer,
  runtime?: WindowsVaultProtectionRuntime,
): Promise<void> {
  const tmpPath = `${filePath}.${process.pid}.${randomBytes(6).toString('hex')}.tmp`;
  try {
    await writeFile(tmpPath, data, { mode: 0o600 });
    await hardenVaultFileAsync(tmpPath, runtime);
    // Same-volume NTFS renames preserve the explicit ACL applied to tmpPath.
    await rename(tmpPath, filePath);
  } catch (err) {
    try {
      await rm(tmpPath, { force: true });
    } catch {
      // Ignore cleanup errors
    }
    throw err;
  }
}

function buildDpapiPowerShellScript(action: 'protect' | 'unprotect'): string {
  const methodCall = action === 'protect' ? 'Protect' : 'Unprotect';
  // Uses built-in .NET System.Security.Cryptography.ProtectedData in CurrentUser scope
  // (internally calls CryptProtectData / CryptUnprotectData with CRYPTPROTECT_UI_FORBIDDEN
  // and null entropy, matching apps/win-shell/src/win32.rs) without per-call C# compilation.
  // Input is read exclusively from stdin (base64) and output written exclusively to stdout (base64).
  return [
    "$ErrorActionPreference = 'Stop'",
    'Add-Type -AssemblyName System.Security',
    '$inputB64 = [Console]::In.ReadToEnd().Trim()',
    'if ([string]::IsNullOrEmpty($inputB64)) { throw "Empty DPAPI input" }',
    '$inputBytes = [Convert]::FromBase64String($inputB64)',
    `$outputBytes = [System.Security.Cryptography.ProtectedData]::${methodCall}($inputBytes, $null, [System.Security.Cryptography.DataProtectionScope]::CurrentUser)`,
    '[Console]::Out.Write([Convert]::ToBase64String($outputBytes))',
  ].join('\n');
}

function decodeDpapiStdout(action: 'protect' | 'unprotect', stdout: string | Buffer): Buffer {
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

function wrapDpapiError(
  action: 'protect' | 'unprotect',
  err: unknown,
  sensitiveValues: readonly string[],
): WindowsVaultProtectionError {
  if (err instanceof WindowsVaultProtectionError) {
    return err;
  }
  const op = action === 'protect' ? 'dpapi-protect' : 'dpapi-unprotect';
  const detail = formatSafeSubprocessError(err, sensitiveValues);
  return new WindowsVaultProtectionError(
    op,
    `Windows DPAPI ${action} failed for vault master key (${detail}). Refusing to fall back to plaintext key storage.`,
    { cause: err },
  );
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
  return decodeDpapiStdout(action, stdout);
}

async function invokeNativeDpapiHelperAsync(
  action: 'protect' | 'unprotect',
  inputB64: string,
  helperPath: string,
  runtime?: WindowsVaultProtectionRuntime,
): Promise<Buffer> {
  const stdout = await runExecFileAsync(
    helperPath,
    ['--hi0-vault', action, '--stdin'],
    runtime,
    inputB64,
  );
  return decodeDpapiStdout(action, stdout);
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
      const powershellBin = resolveWindowsSystem32Path(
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

      return decodeDpapiStdout(action, stdout);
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
    throw wrapDpapiError(action, err, sensitiveValues);
  }
}

async function invokeWindowsDpapiAsync(
  action: 'protect' | 'unprotect',
  inputBytes: Buffer,
  runtime?: WindowsVaultProtectionRuntime,
): Promise<Buffer> {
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

    const env = resolveEnv(runtime);
    const helperPath = env.HI0_SECRET_VAULT_HELPER?.trim() || '';
    let nativeHelperErrDetail: string | null = null;

    if (helperPath && (runtime?.execFile || existsSync(helperPath))) {
      try {
        return await invokeNativeDpapiHelperAsync(action, inputB64, helperPath, runtime);
      } catch (nativeErr) {
        nativeHelperErrDetail = formatSafeSubprocessError(nativeErr, sensitiveValues);
      }
    }

    try {
      const powershellBin = resolveWindowsSystem32Path(
        ['WindowsPowerShell', 'v1.0', 'powershell.exe'],
        env,
      );
      const script = buildDpapiPowerShellScript(action);
      const stdout = await runExecFileAsync(
        powershellBin,
        ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', script],
        runtime,
        inputB64,
      );

      return decodeDpapiStdout(action, stdout);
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
    throw wrapDpapiError(action, err, sensitiveValues);
  }
}

export function protectWithWindowsDpapi(
  plaintext: Buffer,
  runtime?: WindowsVaultProtectionRuntime,
): Buffer {
  return invokeWindowsDpapi('protect', plaintext, runtime);
}

export async function protectWithWindowsDpapiAsync(
  plaintext: Buffer,
  runtime?: WindowsVaultProtectionRuntime,
): Promise<Buffer> {
  return invokeWindowsDpapiAsync('protect', plaintext, runtime);
}

export function unprotectWithWindowsDpapi(
  ciphertext: Buffer,
  runtime?: WindowsVaultProtectionRuntime,
): Buffer {
  return invokeWindowsDpapi('unprotect', ciphertext, runtime);
}

export async function unprotectWithWindowsDpapiAsync(
  ciphertext: Buffer,
  runtime?: WindowsVaultProtectionRuntime,
): Promise<Buffer> {
  return invokeWindowsDpapiAsync('unprotect', ciphertext, runtime);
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

async function formatDpapiSealedMasterKeyAsync(
  key: Buffer,
  runtime?: WindowsVaultProtectionRuntime,
): Promise<string> {
  const sealed = await protectWithWindowsDpapiAsync(key, runtime);
  return `${DPAPI_SEALED_KEY_PREFIX}${sealed.toString('base64')}\n`;
}

function parseDpapiCiphertextOrThrow(raw: string, platform: NodeJS.Platform): Buffer {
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
  return ciphertext;
}

function assertUnsealedMasterKeyLength(unsealed: Buffer): Buffer {
  if (unsealed.length !== 32) {
    throw new WindowsVaultProtectionError(
      'dpapi-unprotect',
      `Windows DPAPI unprotect returned an unexpected master key length (${unsealed.length} bytes).`,
    );
  }
  return unsealed;
}

function createInvalidMasterKeyError(
  masterKeyPath: string,
  legacyEncoding: 'base64' | 'hex',
): WindowsVaultProtectionError {
  return new WindowsVaultProtectionError(
    'invalid-master-key',
    `Vault master key file at ${masterKeyPath} is unreadable or corrupted (expected valid ${legacyEncoding} key or DPAPI-sealed payload). Refusing to overwrite existing key file.`,
  );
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
 *   - Seals new master keys with DPAPI (`ProtectedData.Protect`, `CurrentUser` scope)
 *     in `hi0-dpapi-v1:<base64>` format.
 *   - Automatically migrates legacy plaintext base64/hex master keys in place to DPAPI-sealed format atomically.
 *   - Fails closed with `WindowsVaultProtectionError` if DPAPI sealing/unsealing fails or an existing keyfile is unreadable.
 * - On non-Windows (POSIX):
 *   - Preserves existing `0o700` / `0o600` plaintext keyfile behavior unchanged, failing closed if an existing keyfile is unreadable.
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
      const ciphertext = parseDpapiCiphertextOrThrow(raw, platform);
      const unsealed = unprotectWithWindowsDpapi(ciphertext, runtime);
      return assertUnsealedMasterKeyLength(unsealed);
    }

    const legacyKey = decodeLegacyMasterKey(raw, legacyEncoding);
    if (!legacyKey) {
      throw createInvalidMasterKeyError(masterKeyPath, legacyEncoding);
    }
    if (platform === 'win32') {
      // Migrate legacy plaintext master key in place to DPAPI-sealed format atomically.
      const sealedContent = formatDpapiSealedMasterKey(legacyKey, runtime);
      writeAtomicSecure(masterKeyPath, sealedContent, runtime);
    }
    return legacyKey;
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

/**
 * Non-blocking async counterpart to `loadOrCreateProtectedMasterKey()`.
 */
export async function loadOrCreateProtectedMasterKeyAsync(
  options: LoadOrCreateProtectedMasterKeyOptions,
): Promise<Buffer> {
  const keyPathKey = resolve(options.masterKeyPath);
  const existing = inFlightMasterKeyLoads.get(keyPathKey);
  if (existing) return Buffer.from(await existing);

  const load = async (): Promise<Buffer> => {
    const { vaultDir, masterKeyPath, legacyEncoding, runtime } = options;
    const platform = resolvePlatform(runtime);
    await mkdir(vaultDir, { recursive: true, mode: 0o700 });
    await hardenVaultDirectoryAsync(vaultDir, runtime);

    const loadExisting = async (): Promise<Buffer> => {
      await hardenVaultFileAsync(masterKeyPath, runtime);
      const raw = (await readFile(masterKeyPath, 'utf8')).trim();
      if (isDpapiSealedMasterKey(raw)) {
        const ciphertext = parseDpapiCiphertextOrThrow(raw, platform);
        return assertUnsealedMasterKeyLength(
          await unprotectWithWindowsDpapiAsync(ciphertext, runtime),
        );
      }
      const legacyKey = decodeLegacyMasterKey(raw, legacyEncoding);
      if (!legacyKey) throw createInvalidMasterKeyError(masterKeyPath, legacyEncoding);
      if (platform === 'win32') {
        const sealedContent = await formatDpapiSealedMasterKeyAsync(legacyKey, runtime);
        await writeAtomicSecureAsync(masterKeyPath, sealedContent, runtime);
      }
      return legacyKey;
    };

    if (existsSync(masterKeyPath)) return loadExisting();

    const fresh = randomBytes(32);
    const content =
      platform === 'win32'
        ? await formatDpapiSealedMasterKeyAsync(fresh, runtime)
        : formatLegacyMasterKey(fresh, legacyEncoding);
    try {
      await writeFile(masterKeyPath, content, { flag: 'wx', mode: 0o600 });
    } catch (err) {
      if ((err as NodeJS.ErrnoException | undefined)?.code === 'EEXIST') return loadExisting();
      throw err;
    }
    await hardenVaultFileAsync(masterKeyPath, runtime);
    return fresh;
  };

  const tracked = load().finally(() => {
    if (inFlightMasterKeyLoads.get(keyPathKey) === tracked) {
      inFlightMasterKeyLoads.delete(keyPathKey);
    }
  });
  inFlightMasterKeyLoads.set(keyPathKey, tracked);
  return Buffer.from(await tracked);
}
