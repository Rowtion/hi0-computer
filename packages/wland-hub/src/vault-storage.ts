import { execFile, execFileSync } from 'node:child_process';
import { createCipheriv, createDecipheriv, createHash, randomBytes } from 'node:crypto';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { raceWithTimeout } from './async-timeout.js';
import { redactSecretText } from './redaction.js';

export interface AesGcmSealedBox {
  alg: 'aes-256-gcm';
  iv: string;
  tag: string;
  ciphertext: string;
}

export type NativeVaultBackend = 'macos-keychain' | 'windows-dpapi';

export type NativeHelperReadResult =
  | { status: 'found'; value: string }
  | { status: 'not-found' }
  | { status: 'error' };

export type VaultHelperErrorCode = 'VAULT_UNAVAILABLE' | 'VAULT_WRITE_FAILED';

interface ExecFileSyncError extends Error {
  code?: string | number | null;
  status?: number | null;
  signal?: NodeJS.Signals | null;
  stderr?: string | Buffer | null;
  killed?: boolean;
}

const DEFAULT_NATIVE_HELPER_TIMEOUT_MS = 5_000;
const WINDOWS_DPAPI_HELPER_TIMEOUT_MS = 15_000;
const DEFAULT_ENSURE_LOADED_TIMEOUT_MS = 3_000;
const DEFAULT_FAILURE_BACKOFF_BASE_MS = 5_000;
const DEFAULT_FAILURE_BACKOFF_MAX_MS = 60_000;

export const VAULT_UNAVAILABLE_MESSAGE =
  'The system credential vault is temporarily unavailable. Unlock your system keychain or retry in a moment.';

export function safeChmod(targetPath: string, mode: number): void {
  if (process.platform === 'win32') return;
  try {
    chmodSync(targetPath, mode);
  } catch {
    // Best-effort POSIX permission hardening
  }
}

export function writeAtomicSecure(filePath: string, data: string | Buffer): void {
  const tmpPath = `${filePath}.${process.pid}.${randomBytes(6).toString('hex')}.tmp`;
  try {
    writeFileSync(tmpPath, data, { mode: 0o600 });
    safeChmod(tmpPath, 0o600);
    renameSync(tmpPath, filePath);
    safeChmod(filePath, 0o600);
  } catch (err) {
    try {
      rmSync(tmpPath, { force: true });
    } catch {
      // Ignore cleanup errors
    }
    throw err;
  }
}

export function removeFileBestEffort(filePath: string | null): void {
  if (filePath && existsSync(filePath)) {
    try {
      rmSync(filePath, { force: true });
    } catch {
      // Ignore cleanup errors
    }
  }
}

export function sealAesGcmBox(plaintext: string, key: Buffer, aad?: Buffer): AesGcmSealedBox {
  const iv = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', key, iv);
  if (aad) {
    cipher.setAAD(aad);
  }
  const encrypted = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final()]);
  const tag = cipher.getAuthTag();
  return {
    alg: 'aes-256-gcm',
    iv: iv.toString('base64'),
    tag: tag.toString('base64'),
    ciphertext: encrypted.toString('base64'),
  };
}

export function unsealAesGcmBox(box: AesGcmSealedBox, key: Buffer, aad?: Buffer): string {
  const decipher = createDecipheriv('aes-256-gcm', key, Buffer.from(box.iv, 'base64'));
  if (aad) {
    decipher.setAAD(aad);
  }
  decipher.setAuthTag(Buffer.from(box.tag, 'base64'));
  const decrypted = Buffer.concat([
    decipher.update(Buffer.from(box.ciphertext, 'base64')),
    decipher.final(),
  ]);
  return decrypted.toString('utf8');
}

export function resolveNativeBackend(explicit?: NativeVaultBackend): NativeVaultBackend {
  if (explicit) return explicit;
  const envVal = process.env.HI0_SECRET_VAULT_BACKEND?.trim().toLowerCase();
  if (envVal === 'macos-keychain') return 'macos-keychain';
  if (envVal === 'windows-dpapi') return 'windows-dpapi';
  return process.platform === 'win32' ? 'windows-dpapi' : 'macos-keychain';
}

export class Base64MasterKeyLoader {
  private readonly vaultDir: string | null;
  private readonly masterKeyPath: string | null;
  private readonly masterKeyOverride?: Buffer;
  private cachedMasterKey?: Buffer;

  constructor(options: {
    vaultDir: string | null;
    masterKeyPath: string | null;
    masterKeyOverride?: Buffer;
  }) {
    this.vaultDir = options.vaultDir;
    this.masterKeyPath = options.masterKeyPath;
    this.masterKeyOverride = options.masterKeyOverride;
  }

  getOrCreate(): Buffer {
    if (this.masterKeyOverride) return this.masterKeyOverride;
    if (this.cachedMasterKey) return this.cachedMasterKey;

    const envMaster = process.env.HI0_VAULT_MASTER_KEY?.trim();
    if (envMaster) {
      this.cachedMasterKey = createHash('sha256').update(envMaster, 'utf8').digest();
      return this.cachedMasterKey;
    }

    if (this.masterKeyPath && this.vaultDir) {
      mkdirSync(this.vaultDir, { recursive: true, mode: 0o700 });
      safeChmod(this.vaultDir, 0o700);
      if (existsSync(this.masterKeyPath)) {
        safeChmod(this.masterKeyPath, 0o600);
        const raw = readFileSync(this.masterKeyPath, 'utf8').trim();
        const decoded = Buffer.from(raw, 'base64');
        if (decoded.length === 32) {
          this.cachedMasterKey = decoded;
          return decoded;
        }
      }
      const generated = randomBytes(32);
      writeAtomicSecure(this.masterKeyPath, generated.toString('base64'));
      this.cachedMasterKey = generated;
      return generated;
    }

    this.cachedMasterKey = randomBytes(32);
    return this.cachedMasterKey;
  }
}

export interface NativeVaultHelperClientOptions {
  accountName: string;
  logPrefix: string;
  baseDataDir: string | null;
  nativeHelperPath?: string;
  nativeBackend?: NativeVaultBackend;
  nativeHelperTimeoutMs?: number;
  failureBackoffBaseMs?: number;
  failureBackoffMaxMs?: number;
  getStorageBackend: () => string;
  createError: (code: VaultHelperErrorCode, message: string) => Error;
}

export class NativeVaultHelperClient {
  private readonly accountName: string;
  private readonly logPrefix: string;
  private readonly baseDataDir: string | null;
  readonly helperPath: string | null;
  readonly backend: NativeVaultBackend | null;
  readonly timeoutMs: number;
  private readonly failureBackoffBaseMs: number;
  private readonly failureBackoffMaxMs: number;
  private readonly getStorageBackend: () => string;
  private readonly createError: (code: VaultHelperErrorCode, message: string) => Error;

  private nextRetryAtMs = 0;
  private consecutiveReadFailures = 0;
  private inFlightRefresh: Promise<void> | null = null;

  constructor(options: NativeVaultHelperClientOptions) {
    this.accountName = options.accountName;
    this.logPrefix = options.logPrefix;
    this.baseDataDir = options.baseDataDir;
    this.getStorageBackend = options.getStorageBackend;
    this.createError = options.createError;

    const envHelper = options.nativeHelperPath ?? process.env.HI0_SECRET_VAULT_HELPER?.trim() ?? '';
    if (envHelper && existsSync(envHelper)) {
      this.helperPath = envHelper;
      this.backend = resolveNativeBackend(options.nativeBackend);
    } else {
      this.helperPath = null;
      this.backend = null;
    }

    const defaultTimeoutMs =
      this.backend === 'windows-dpapi'
        ? WINDOWS_DPAPI_HELPER_TIMEOUT_MS
        : DEFAULT_NATIVE_HELPER_TIMEOUT_MS;
    this.timeoutMs = Math.max(
      50,
      typeof options.nativeHelperTimeoutMs === 'number' && options.nativeHelperTimeoutMs > 0
        ? options.nativeHelperTimeoutMs
        : defaultTimeoutMs,
    );
    this.failureBackoffBaseMs = Math.max(
      0,
      typeof options.failureBackoffBaseMs === 'number' &&
        Number.isFinite(options.failureBackoffBaseMs)
        ? options.failureBackoffBaseMs
        : DEFAULT_FAILURE_BACKOFF_BASE_MS,
    );
    this.failureBackoffMaxMs = Math.max(
      this.failureBackoffBaseMs,
      typeof options.failureBackoffMaxMs === 'number' &&
        Number.isFinite(options.failureBackoffMaxMs)
        ? options.failureBackoffMaxMs
        : DEFAULT_FAILURE_BACKOFF_MAX_MS,
    );
  }

  get enabled(): boolean {
    return this.helperPath !== null;
  }

  private buildHelperArgs(action: 'get' | 'set' | 'delete'): string[] {
    const args = ['--hi0-vault', action, this.accountName];
    if (this.baseDataDir) {
      args.push('--data-dir', this.baseDataDir);
    }
    return args;
  }

  logDiagnostic(
    operation: 'read' | 'write' | 'delete',
    err: unknown,
    sensitiveSecrets: readonly string[] = [],
  ): void {
    const e = err as ExecFileSyncError | undefined;
    const parts: string[] = [`backend=${this.getStorageBackend()}`];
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
    const rawDetail =
      err instanceof SyntaxError
        ? 'Invalid JSON payload in credential vault'
        : rawStderr.trim() || (e instanceof Error ? e.message : String(err ?? ''));
    if (rawDetail) {
      let safeDetail = redactSecretText(rawDetail);
      for (const secret of sensitiveSecrets) {
        if (secret) {
          safeDetail = safeDetail.split(secret).join('[REDACTED]');
        }
      }
      const compact = safeDetail.replace(/\s+/g, ' ').slice(0, 240);
      if (compact) {
        parts.push(`detail=${compact}`);
      }
    }
    console.warn(`${this.logPrefix} Vault ${operation} failed (${parts.join(', ')})`);
  }

  readSync(): NativeHelperReadResult {
    if (!this.helperPath) return { status: 'not-found' };
    try {
      const out = execFileSync(this.helperPath, this.buildHelperArgs('get'), {
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'pipe'],
        timeout: this.timeoutMs,
      });
      const trimmed = out.trim();
      return trimmed.length > 0 ? { status: 'found', value: trimmed } : { status: 'not-found' };
    } catch (err) {
      const e = err as ExecFileSyncError | undefined;
      if (e?.status === 2 && !e.signal && e.code !== 'ETIMEDOUT') {
        return { status: 'not-found' };
      }
      this.logDiagnostic('read', err);
      return { status: 'error' };
    }
  }

  readAsync(): Promise<NativeHelperReadResult> {
    if (!this.helperPath) return Promise.resolve({ status: 'not-found' });
    const helperPath = this.helperPath;
    const args = this.buildHelperArgs('get');
    return new Promise<NativeHelperReadResult>((resolveResult) => {
      const child = execFile(
        helperPath,
        args,
        {
          encoding: 'utf8',
          timeout: this.timeoutMs,
          windowsHide: true,
        },
        (err, stdout, stderr) => {
          if (!err) {
            const trimmed = (stdout ?? '').trim();
            resolveResult(
              trimmed.length > 0 ? { status: 'found', value: trimmed } : { status: 'not-found' },
            );
            return;
          }
          const e = err as ExecFileSyncError;
          const exitCode =
            typeof e.code === 'number'
              ? e.code
              : typeof e.status === 'number'
                ? e.status
                : undefined;
          const isTimedOut = Boolean(e.killed) || e.code === 'ETIMEDOUT';
          if (exitCode === 2 && !e.signal && !isTimedOut) {
            resolveResult({ status: 'not-found' });
            return;
          }
          const diagErr: ExecFileSyncError = Object.assign(new Error(e.message), {
            code: isTimedOut ? 'ETIMEDOUT' : e.code,
            status: exitCode ?? null,
            signal: e.signal ?? null,
            stderr: stderr ?? e.stderr ?? null,
          });
          this.logDiagnostic('read', diagErr);
          resolveResult({ status: 'error' });
        },
      );
      child.stdin?.end();
    });
  }

  clearFailureBackoff(): void {
    this.consecutiveReadFailures = 0;
    this.nextRetryAtMs = 0;
  }

  recordReadFailure(): void {
    this.consecutiveReadFailures += 1;
    const exponent = Math.min(this.consecutiveReadFailures - 1, 10);
    const delayMs = Math.min(this.failureBackoffMaxMs, this.failureBackoffBaseMs * 2 ** exponent);
    this.nextRetryAtMs = Date.now() + delayMs;
  }

  writeSync(
    payload: string,
    options: {
      sensitiveSecrets?: readonly string[];
      writeFailedMessage: string;
    },
  ): void {
    if (!this.helperPath) return;
    try {
      execFileSync(this.helperPath, this.buildHelperArgs('set'), {
        input: payload,
        encoding: 'utf8',
        stdio: ['pipe', 'pipe', 'pipe'],
        timeout: this.timeoutMs,
      });
    } catch (err) {
      this.logDiagnostic('write', err, options.sensitiveSecrets);
      const e = err as ExecFileSyncError | undefined;
      const isUnavailable =
        e?.code === 'ETIMEDOUT' || Boolean(e?.signal) || typeof e?.status !== 'number';
      if (isUnavailable) {
        throw this.createError('VAULT_UNAVAILABLE', VAULT_UNAVAILABLE_MESSAGE);
      }
      throw this.createError('VAULT_WRITE_FAILED', options.writeFailedMessage);
    }
  }

  deleteSync(
    options:
      | { throwOnError: false }
      | { throwOnError: true; deleteFailedMessage: string },
  ): void {
    if (!this.helperPath) return;
    try {
      execFileSync(this.helperPath, this.buildHelperArgs('delete'), {
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'pipe'],
        timeout: this.timeoutMs,
      });
    } catch (err) {
      if (!options.throwOnError) {
        // Treat already-deleted or unavailable helper as best-effort cleanup
        return;
      }
      this.logDiagnostic('delete', err);
      const e = err as ExecFileSyncError | undefined;
      const isUnavailable =
        e?.code === 'ETIMEDOUT' || Boolean(e?.signal) || typeof e?.status !== 'number';
      if (isUnavailable) {
        throw this.createError('VAULT_UNAVAILABLE', VAULT_UNAVAILABLE_MESSAGE);
      }
      throw this.createError('VAULT_WRITE_FAILED', options.deleteFailedMessage);
    }
  }

  refreshAsync(options: {
    isLoaded: () => boolean;
    getGeneration: () => number;
    onLocalLoad: () => void;
    onNativeResult: (result: NativeHelperReadResult) => void;
  }): Promise<void> {
    if (options.isLoaded()) {
      return Promise.resolve();
    }
    if (!this.helperPath) {
      options.onLocalLoad();
      return Promise.resolve();
    }
    if (this.inFlightRefresh) {
      return this.inFlightRefresh;
    }
    const generation = options.getGeneration();
    const promise = this.readAsync()
      .then((nativeResult) => {
        if (options.isLoaded() || generation !== options.getGeneration()) {
          return;
        }
        options.onNativeResult(nativeResult);
      })
      .finally(() => {
        if (this.inFlightRefresh === promise) {
          this.inFlightRefresh = null;
        }
      });
    this.inFlightRefresh = promise;
    return promise;
  }

  async ensureLoadedAsync(options: {
    isSelfLoaded: () => boolean;
    isFullyLoaded?: () => boolean;
    onLocalLoad: () => void;
    refreshSelf: () => Promise<void>;
    extraTasks?: (effectiveTimeoutMs: number) => Array<Promise<unknown>>;
    timeoutMs?: number;
  }): Promise<boolean> {
    const checkFullyLoaded = options.isFullyLoaded ?? options.isSelfLoaded;
    if (checkFullyLoaded()) {
      return true;
    }
    const requestedTimeoutMs =
      typeof options.timeoutMs === 'number' &&
      Number.isFinite(options.timeoutMs) &&
      options.timeoutMs > 0
        ? options.timeoutMs
        : DEFAULT_ENSURE_LOADED_TIMEOUT_MS;
    const effectiveTimeoutMs = Math.min(requestedTimeoutMs, this.timeoutMs);

    const tasks: Array<Promise<unknown>> = [];
    if (!options.isSelfLoaded()) {
      if (!this.helperPath) {
        options.onLocalLoad();
      } else if (
        this.inFlightRefresh ||
        this.consecutiveReadFailures === 0 ||
        Date.now() >= this.nextRetryAtMs
      ) {
        tasks.push(options.refreshSelf());
      }
    }
    if (options.extraTasks) {
      tasks.push(...options.extraTasks(effectiveTimeoutMs));
    }

    if (tasks.length === 0) {
      return checkFullyLoaded();
    }

    await raceWithTimeout(Promise.all(tasks), effectiveTimeoutMs);
    return checkFullyLoaded();
  }

  readForSyncLoad(options: {
    forMutation?: boolean;
    triggerAsyncRefresh: () => Promise<void>;
  }): NativeHelperReadResult | null {
    if (!options.forMutation) {
      if (this.inFlightRefresh) {
        return null;
      }
      if (this.consecutiveReadFailures > 0) {
        if (Date.now() < this.nextRetryAtMs) {
          return null;
        }
        void options.triggerAsyncRefresh();
        return null;
      }
    }
    return this.readSync();
  }
}
