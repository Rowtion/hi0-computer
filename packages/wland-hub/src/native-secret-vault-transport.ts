import { execFile, execFileSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { redactSecretText } from './redaction.js';

export type NativeSecretVaultBackend = 'macos-keychain' | 'windows-dpapi';

export type GeminiVaultErrorCode = 'VAULT_UNAVAILABLE' | 'VAULT_WRITE_FAILED';

export class GeminiVaultError extends Error {
  readonly code: GeminiVaultErrorCode;
  readonly status: 500 | 503;
  readonly statusCode: 500 | 503;

  constructor(code: GeminiVaultErrorCode, message: string, options?: { cause?: unknown }) {
    super(message, options);
    this.name = 'GeminiVaultError';
    this.code = code;
    const httpStatus = code === 'VAULT_UNAVAILABLE' ? 503 : 500;
    this.status = httpStatus;
    this.statusCode = httpStatus;
  }
}

export type NativeHelperReadResult =
  | { status: 'found'; payload: string }
  | { status: 'not-found' }
  | { status: 'error' };

interface ExecFileSyncError extends Error {
  code?: string | number | null;
  status?: number | null;
  signal?: NodeJS.Signals | null;
  stderr?: string | Buffer | null;
  killed?: boolean;
}

export interface NativeSecretVaultTransportOptions {
  accountName: string;
  logPrefix: string;
  writeErrorMessage: string;
  deleteErrorMessage?: string;
  bestEffortDelete?: boolean;
  baseDataDir?: string | null;
  nativeHelperPath?: string;
  nativeBackend?: NativeSecretVaultBackend;
  nativeHelperTimeoutMs?: number;
  failureBackoffBaseMs?: number;
  failureBackoffMaxMs?: number;
}

const DEFAULT_NATIVE_HELPER_TIMEOUT_MS = 5_000;
const WINDOWS_DPAPI_HELPER_TIMEOUT_MS = 15_000;
const DEFAULT_FAILURE_BACKOFF_BASE_MS = 5_000;
const DEFAULT_FAILURE_BACKOFF_MAX_MS = 60_000;
const VAULT_UNAVAILABLE_MESSAGE =
  'The system credential vault is temporarily unavailable. Unlock your system keychain or retry in a moment.';

export function resolveNativeBackend(
  explicit?: NativeSecretVaultBackend,
): NativeSecretVaultBackend {
  if (explicit) return explicit;
  const envVal = process.env.HI0_SECRET_VAULT_BACKEND?.trim().toLowerCase();
  if (envVal === 'macos-keychain') return 'macos-keychain';
  if (envVal === 'windows-dpapi') return 'windows-dpapi';
  return process.platform === 'win32' ? 'windows-dpapi' : 'macos-keychain';
}

export class NativeSecretVaultTransport {
  readonly helperPath: string | null;
  readonly backend: NativeSecretVaultBackend | null;
  private readonly accountName: string;
  private readonly logPrefix: string;
  private readonly writeErrorMessage: string;
  private readonly deleteErrorMessage: string;
  private readonly bestEffortDelete: boolean;
  private readonly baseDataDir: string | null;
  private readonly timeoutMs: number;
  private readonly failureBackoffBaseMs: number;
  private readonly failureBackoffMaxMs: number;
  private nextRetryAtMs = 0;
  private consecutiveReadFailures = 0;

  constructor(options: NativeSecretVaultTransportOptions) {
    this.accountName = options.accountName;
    this.logPrefix = options.logPrefix;
    this.writeErrorMessage = options.writeErrorMessage;
    this.deleteErrorMessage =
      options.deleteErrorMessage ??
      'Failed to delete credentials from the system credential vault.';
    this.bestEffortDelete = options.bestEffortDelete ?? false;
    this.baseDataDir = options.baseDataDir ?? null;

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

  get isEnabled(): boolean {
    return this.helperPath !== null;
  }

  buildHelperArgs(action: 'get' | 'set' | 'delete'): string[] {
    const args = ['--hi0-vault', action, this.accountName];
    if (this.baseDataDir) {
      args.push('--data-dir', this.baseDataDir);
    }
    return args;
  }

  logDiagnostic(
    operation: 'read' | 'write' | 'delete',
    err: unknown,
    options: { backend?: string; sensitiveSecrets?: readonly string[] } = {},
  ): void {
    const e = err as ExecFileSyncError | undefined;
    const parts: string[] = [`backend=${options.backend ?? this.backend ?? 'memory'}`];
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
      for (const secret of options.sensitiveSecrets ?? []) {
        if (secret) {
          safeDetail = safeDetail.split(secret).join('[REDACTED]');
        }
      }
      const compact = safeDetail.replace(/\s+/g, ' ').slice(0, 240);
      if (compact) {
        parts.push(`detail=${compact}`);
      }
    }
    console.warn(`[${this.logPrefix}] Vault ${operation} failed (${parts.join(', ')})`);
  }

  hasReadFailure(): boolean {
    return this.consecutiveReadFailures > 0;
  }

  isInBackoffWindow(now = Date.now()): boolean {
    return this.consecutiveReadFailures > 0 && now < this.nextRetryAtMs;
  }

  clearFailureBackoff(): void {
    this.consecutiveReadFailures = 0;
    this.nextRetryAtMs = 0;
  }

  recordReadFailure(now = Date.now()): void {
    this.consecutiveReadFailures += 1;
    const exponent = Math.min(this.consecutiveReadFailures - 1, 10);
    const delayMs = Math.min(this.failureBackoffMaxMs, this.failureBackoffBaseMs * 2 ** exponent);
    this.nextRetryAtMs = now + delayMs;
  }

  readSync(backendLabel?: string): NativeHelperReadResult {
    if (!this.helperPath) return { status: 'not-found' };
    try {
      const out = execFileSync(this.helperPath, this.buildHelperArgs('get'), {
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'pipe'],
        timeout: this.timeoutMs,
      });
      const trimmed = out.trim();
      return trimmed.length > 0 ? { status: 'found', payload: trimmed } : { status: 'not-found' };
    } catch (err) {
      const e = err as ExecFileSyncError | undefined;
      if (e?.status === 2 && !e.signal && e.code !== 'ETIMEDOUT') {
        return { status: 'not-found' };
      }
      this.logDiagnostic('read', err, { backend: backendLabel });
      return { status: 'error' };
    }
  }

  readAsync(backendLabel?: string): Promise<NativeHelperReadResult> {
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
              trimmed.length > 0 ? { status: 'found', payload: trimmed } : { status: 'not-found' },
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
          this.logDiagnostic('read', diagErr, { backend: backendLabel });
          resolveResult({ status: 'error' });
        },
      );
      child.stdin?.end();
    });
  }

  writeSync(
    serializedPayload: string,
    options: { backend?: string; sensitiveSecrets?: readonly string[] } = {},
  ): void {
    if (!this.helperPath) return;
    try {
      execFileSync(this.helperPath, this.buildHelperArgs('set'), {
        input: serializedPayload,
        encoding: 'utf8',
        stdio: ['pipe', 'pipe', 'pipe'],
        timeout: this.timeoutMs,
      });
    } catch (err) {
      this.logDiagnostic('write', err, options);
      const e = err as ExecFileSyncError | undefined;
      const isUnavailable =
        e?.code === 'ETIMEDOUT' || Boolean(e?.signal) || typeof e?.status !== 'number';
      if (isUnavailable) {
        throw new GeminiVaultError('VAULT_UNAVAILABLE', VAULT_UNAVAILABLE_MESSAGE);
      }
      throw new GeminiVaultError('VAULT_WRITE_FAILED', this.writeErrorMessage);
    }
  }

  deleteSync(backendLabel?: string): void {
    if (!this.helperPath) return;
    try {
      execFileSync(this.helperPath, this.buildHelperArgs('delete'), {
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'pipe'],
        timeout: this.timeoutMs,
      });
    } catch (err) {
      if (this.bestEffortDelete) {
        // Treat already-deleted or unavailable helper as best-effort cleanup
        return;
      }
      this.logDiagnostic('delete', err, { backend: backendLabel });
      const e = err as ExecFileSyncError | undefined;
      const isUnavailable =
        e?.code === 'ETIMEDOUT' || Boolean(e?.signal) || typeof e?.status !== 'number';
      if (isUnavailable) {
        throw new GeminiVaultError('VAULT_UNAVAILABLE', VAULT_UNAVAILABLE_MESSAGE);
      }
      throw new GeminiVaultError('VAULT_WRITE_FAILED', this.deleteErrorMessage);
    }
  }
}
