import { execFile, execFileSync } from 'node:child_process';
import { createCipheriv, createDecipheriv, createHash, randomBytes } from 'node:crypto';
import {
  existsSync,
  mkdirSync,
  readFileSync,
  rmSync,
} from 'node:fs';
import { readFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import {
  extractModelInfosFromPayload,
  maskApiKey,
  type ProviderSecretStore,
} from '@hi0/managed-agent';
import type { ManagedModelInfo } from '@hi0/protocol';
import { raceWithTimeout } from './async-timeout.js';
import { proxyFetch } from './proxy-fetch.js';
import { redactSecretText } from './redaction.js';
import {
  hardenVaultDirectory,
  hardenVaultDirectoryAsync,
  hardenVaultFile,
  hardenVaultFileAsync,
  loadOrCreateProtectedMasterKey,
  loadOrCreateProtectedMasterKeyAsync,
  resolveCurrentWindowsUserSidAsync,
  WindowsVaultProtectionError,
  type WindowsVaultProtectionRuntime,
  writeAtomicSecure,
} from './windows-vault-protection.js';

export type GeminiSecretStorageBackend =
  | 'macos-keychain'
  | 'windows-dpapi'
  | 'encrypted-vault'
  | 'memory';

type GeminiKeyValidationErrorCode =
  | 'MISSING_KEY'
  | 'INVALID_KEY'
  | 'QUOTA_EXCEEDED'
  | 'NETWORK_ERROR';

export interface GeminiKeyPublicStatus {
  configured: boolean;
  provider: 'gemini';
  storageBackend: GeminiSecretStorageBackend;
  maskedKey?: string;
  verifiedAt?: number;
}

export type GeminiKeyValidationResult =
  | {
      ok: true;
      latencyMs: number;
      modelsCount: number;
      discoveredModels: string[];
      discoveredModelInfos: ManagedModelInfo[];
    }
  | {
      ok: false;
      code: GeminiKeyValidationErrorCode;
      status: number;
      error: string;
      latencyMs: number;
    };

interface AesGcmSealedBox {
  alg: 'aes-256-gcm';
  iv: string;
  tag: string;
  ciphertext: string;
}

interface EncryptedGeminiKeyEnvelope {
  version: 1;
  updatedAt: number;
  verifiedAt?: number;
  sealed: AesGcmSealedBox;
}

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

type NativeHelperReadResult =
  | { status: 'found'; secret: string }
  | { status: 'not-found' }
  | { status: 'error' };

interface ExecFileSyncError extends Error {
  code?: string | number | null;
  status?: number | null;
  signal?: NodeJS.Signals | null;
  stderr?: string | Buffer | null;
  killed?: boolean;
}

export interface GeminiKeyVaultOptions {
  /** Host data directory (e.g. `<baseDataDir>`). When omitted without native helper, operates strictly in memory. */
  baseDataDir?: string;
  /** Optional native OS vault helper binary (`mac-shell` Keychain or `win-shell` DPAPI). Defaults to `HI0_SECRET_VAULT_HELPER`. */
  nativeHelperPath?: string;
  /** Optional explicit backend label (`macos-keychain` | `windows-dpapi`). Defaults to `HI0_SECRET_VAULT_BACKEND` or platform inference. */
  nativeBackend?: 'macos-keychain' | 'windows-dpapi';
  /** Optional timeout override in milliseconds for native OS vault helper invocations (default 5000ms, 15000ms for Windows DPAPI). */
  nativeHelperTimeoutMs?: number;
  /** Optional initial exponential backoff delay in milliseconds after a failed native helper read (default 5000ms). */
  failureBackoffBaseMs?: number;
  /** Optional maximum exponential backoff delay in milliseconds after repeated failed native helper reads (default 60000ms). */
  failureBackoffMaxMs?: number;
  /** Optional 32-byte master key override for deterministic testing of the encrypted vault fallback. */
  masterKey?: Buffer;
  /** Optional Windows vault protection runtime overrides for deterministic cross-platform testing. */
  vaultProtection?: WindowsVaultProtectionRuntime;
}

const VAULT_ACCOUNT_NAME = 'gemini-api-key';
const DEFAULT_GEMINI_API_BASE = 'https://generativelanguage.googleapis.com';
const VALIDATION_TIMEOUT_MS = 12_000;
const DEFAULT_NATIVE_HELPER_TIMEOUT_MS = 5_000;
const WINDOWS_DPAPI_HELPER_TIMEOUT_MS = 15_000;
const DEFAULT_ENSURE_LOADED_TIMEOUT_MS = 3_000;
const DEFAULT_FAILURE_BACKOFF_BASE_MS = 5_000;
const DEFAULT_FAILURE_BACKOFF_MAX_MS = 60_000;

interface EnvelopeReadResult {
  found: boolean;
  secret: string | null;
  verifiedAt?: number;
}

function sealSecret(plaintext: string, key: Buffer): AesGcmSealedBox {
  const iv = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', key, iv);
  const encrypted = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final()]);
  const tag = cipher.getAuthTag();
  return {
    alg: 'aes-256-gcm',
    iv: iv.toString('base64'),
    tag: tag.toString('base64'),
    ciphertext: encrypted.toString('base64'),
  };
}

function unsealSecret(box: AesGcmSealedBox, key: Buffer): string {
  const decipher = createDecipheriv('aes-256-gcm', key, Buffer.from(box.iv, 'base64'));
  decipher.setAuthTag(Buffer.from(box.tag, 'base64'));
  const decrypted = Buffer.concat([
    decipher.update(Buffer.from(box.ciphertext, 'base64')),
    decipher.final(),
  ]);
  return decrypted.toString('utf8');
}

function resolveNativeBackend(
  explicit?: 'macos-keychain' | 'windows-dpapi',
): 'macos-keychain' | 'windows-dpapi' {
  if (explicit) return explicit;
  const envVal = process.env.HI0_SECRET_VAULT_BACKEND?.trim().toLowerCase();
  if (envVal === 'macos-keychain') return 'macos-keychain';
  if (envVal === 'windows-dpapi') return 'windows-dpapi';
  return process.platform === 'win32' ? 'windows-dpapi' : 'macos-keychain';
}

/**
 * Validates a Gemini API key against the official Gemini `/v1beta/models` endpoint,
 * classifying failures into actionable categories (`INVALID_KEY`, `QUOTA_EXCEEDED`, `NETWORK_ERROR`).
 * Never includes the raw API key in any returned error string.
 */
export async function validateGeminiApiKey(
  rawApiKey: string,
  options: {
    fetchImpl?: typeof fetch;
    baseUrl?: string;
    timeoutMs?: number;
  } = {},
): Promise<GeminiKeyValidationResult> {
  const startedAt = Date.now();
  const apiKey = typeof rawApiKey === 'string' ? rawApiKey.trim() : '';
  if (!apiKey) {
    return {
      ok: false,
      code: 'MISSING_KEY',
      status: 400,
      error: 'Please enter a Gemini API key.',
      latencyMs: 0,
    };
  }

  const fetchFn = options.fetchImpl ?? proxyFetch;
  const base = (options.baseUrl?.trim() || DEFAULT_GEMINI_API_BASE).replace(/\/+$/, '');
  const endpoint = base.endsWith('/v1beta') ? `${base}/models` : `${base}/v1beta/models`;
  const timeoutMs = Math.max(1000, options.timeoutMs ?? VALIDATION_TIMEOUT_MS);

  try {
    const res = await fetchFn(endpoint, {
      method: 'GET',
      headers: {
        Accept: 'application/json',
        'x-goog-api-key': apiKey,
      },
      signal: AbortSignal.timeout(timeoutMs),
      redirect: 'manual',
    });
    const latencyMs = Math.max(1, Date.now() - startedAt);

    if (res.ok) {
      const payload = (await res.json().catch(() => ({}))) as { models?: unknown[] };
      const modelsCount = Array.isArray(payload?.models) ? payload.models.length : 0;
      const discoveredModelInfos = extractModelInfosFromPayload(
        payload,
        'gemini',
        undefined,
        'live',
      );
      const discoveredModels = discoveredModelInfos.map((info) => info.id);
      return {
        ok: true,
        latencyMs,
        modelsCount,
        discoveredModels,
        discoveredModelInfos,
      };
    }

    const rawBody = await res.text().catch(() => '');
    const safeBody = redactSecretText(rawBody).split(apiKey).join('[REDACTED]');
    const lower = safeBody.toLowerCase();

    if (
      res.status === 429 ||
      lower.includes('resource_exhausted') ||
      lower.includes('quota') ||
      lower.includes('billing') ||
      lower.includes('rate_limit')
    ) {
      return {
        ok: false,
        code: 'QUOTA_EXCEEDED',
        status: 429,
        error:
          'Gemini API quota or billing limit reached. Check your Google AI Studio quota or billing settings and try again.',
        latencyMs,
      };
    }

    if (
      res.status === 400 ||
      res.status === 401 ||
      res.status === 403 ||
      lower.includes('api_key_invalid') ||
      lower.includes('api key not valid') ||
      lower.includes('permission_denied') ||
      lower.includes('unauthenticated')
    ) {
      return {
        ok: false,
        code: 'INVALID_KEY',
        status: 401,
        error:
          'Invalid Gemini API key. Verify that you copied the full key from Google AI Studio without extra spaces.',
        latencyMs,
      };
    }

    return {
      ok: false,
      code: 'NETWORK_ERROR',
      status: res.status >= 500 ? 502 : res.status,
      error: `Gemini API returned HTTP ${res.status}. Check your network connection and try again.`,
      latencyMs,
    };
  } catch (err) {
    const latencyMs = Math.max(1, Date.now() - startedAt);
    const isAbort =
      err instanceof Error &&
      (err.name === 'AbortError' ||
        err.name === 'TimeoutError' ||
        err.message.includes('aborted'));
    return {
      ok: false,
      code: 'NETWORK_ERROR',
      status: 502,
      error: isAbort
        ? 'Connection to the Gemini API timed out. Check your internet connection or proxy settings and retry.'
        : 'Unable to reach the Gemini API. Check your internet connection or proxy settings and retry.',
      latencyMs,
    };
  }
}

/**
 * OS-vault-backed secret store for the user's Gemini BYOK API key.
 * - Uses macOS Keychain (`mac-shell`) or Windows DPAPI (`win-shell`) when `HI0_SECRET_VAULT_HELPER` is configured.
 * - Falls back to AES-256-GCM encrypted storage (`<baseDataDir>/vault/gemini-key.enc.json` + `0600` key) when on disk without a native shell.
 * - Never writes the raw Gemini API key in plaintext to disk or returns it in public status snapshots.
 */
export class GeminiKeyVault {
  private readonly baseDataDir: string | null;
  private readonly vaultDir: string | null;
  private readonly envelopePath: string | null;
  private readonly masterKeyPath: string | null;
  private readonly nativeHelperPath: string | null;
  private readonly nativeBackend: 'macos-keychain' | 'windows-dpapi' | null;
  private readonly nativeHelperTimeoutMs: number;
  private readonly failureBackoffBaseMs: number;
  private readonly failureBackoffMaxMs: number;
  private storageBackend: GeminiSecretStorageBackend;
  private masterKeyOverride?: Buffer;
  private readonly vaultProtection?: WindowsVaultProtectionRuntime;
  private cachedMasterKey?: Buffer;
  private cachedSecret: string | null = null;
  private verifiedAt: number | undefined = undefined;
  private loaded = false;
  private nextRetryAtMs = 0;
  private consecutiveReadFailures = 0;
  private inFlightRefresh: Promise<void> | null = null;
  private stateGeneration = 0;

  constructor(options: GeminiKeyVaultOptions = {}) {
    this.baseDataDir = options.baseDataDir ? resolve(options.baseDataDir) : null;
    this.vaultDir = this.baseDataDir ? join(this.baseDataDir, 'vault') : null;
    this.envelopePath = this.vaultDir ? join(this.vaultDir, 'gemini-key.enc.json') : null;
    this.masterKeyPath = this.vaultDir ? join(this.vaultDir, 'gemini-key.master.key') : null;
    this.masterKeyOverride = options.masterKey;
    this.vaultProtection = options.vaultProtection;

    const envHelper = options.nativeHelperPath ?? process.env.HI0_SECRET_VAULT_HELPER?.trim() ?? '';
    if (envHelper && existsSync(envHelper)) {
      this.nativeHelperPath = envHelper;
      this.nativeBackend = resolveNativeBackend(options.nativeBackend);
      this.storageBackend = this.nativeBackend;
    } else {
      this.nativeHelperPath = null;
      this.nativeBackend = null;
      this.storageBackend = this.envelopePath ? 'encrypted-vault' : 'memory';
    }

    const defaultTimeoutMs =
      this.nativeBackend === 'windows-dpapi'
        ? WINDOWS_DPAPI_HELPER_TIMEOUT_MS
        : DEFAULT_NATIVE_HELPER_TIMEOUT_MS;
    this.nativeHelperTimeoutMs = Math.max(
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

  getStorageBackend(): GeminiSecretStorageBackend {
    return this.storageBackend;
  }

  isLoaded(): boolean {
    return this.loaded;
  }

  private getOrCreateMasterKey(): Buffer {
    if (this.masterKeyOverride) return this.masterKeyOverride;
    if (this.cachedMasterKey) return this.cachedMasterKey;

    const envMaster = process.env.HI0_VAULT_MASTER_KEY?.trim();
    if (envMaster) {
      this.cachedMasterKey = createHash('sha256').update(envMaster, 'utf8').digest();
      return this.cachedMasterKey;
    }

    if (this.masterKeyPath && this.vaultDir) {
      const key = loadOrCreateProtectedMasterKey({
        vaultDir: this.vaultDir,
        masterKeyPath: this.masterKeyPath,
        legacyEncoding: 'base64',
        runtime: this.vaultProtection,
      });
      this.cachedMasterKey = key;
      return key;
    }

    this.cachedMasterKey = randomBytes(32);
    return this.cachedMasterKey;
  }

  private async getOrCreateMasterKeyAsync(): Promise<Buffer> {
    if (this.masterKeyOverride) return this.masterKeyOverride;
    if (this.cachedMasterKey) return this.cachedMasterKey;

    const envMaster = process.env.HI0_VAULT_MASTER_KEY?.trim();
    if (envMaster) {
      this.cachedMasterKey = createHash('sha256').update(envMaster, 'utf8').digest();
      return this.cachedMasterKey;
    }

    if (this.masterKeyPath && this.vaultDir) {
      const key = await loadOrCreateProtectedMasterKeyAsync({
        vaultDir: this.vaultDir,
        masterKeyPath: this.masterKeyPath,
        legacyEncoding: 'base64',
        runtime: this.vaultProtection,
      });
      this.cachedMasterKey = key;
      return key;
    }

    this.cachedMasterKey = randomBytes(32);
    return this.cachedMasterKey;
  }

  private async prewarmWindowsVaultStateAsync(): Promise<void> {
    const hasEnvelope = Boolean(this.envelopePath && existsSync(this.envelopePath));
    const hasMasterKey = Boolean(this.masterKeyPath && existsSync(this.masterKeyPath));
    if (!hasEnvelope && !hasMasterKey) {
      return;
    }
    const platform = this.vaultProtection?.platform ?? process.platform;
    if (platform === 'win32') {
      await resolveCurrentWindowsUserSidAsync(this.vaultProtection).catch(() => {});
    }
    if (
      !this.masterKeyOverride &&
      !this.cachedMasterKey &&
      !process.env.HI0_VAULT_MASTER_KEY?.trim() &&
      this.masterKeyPath &&
      this.vaultDir &&
      hasMasterKey
    ) {
      await this.getOrCreateMasterKeyAsync();
    }
  }

  private buildHelperArgs(action: 'get' | 'set' | 'delete'): string[] {
    const args = ['--hi0-vault', action, VAULT_ACCOUNT_NAME];
    if (this.baseDataDir) {
      args.push('--data-dir', this.baseDataDir);
    }
    return args;
  }

  private resolveHelperInvocation(action: 'get' | 'set' | 'delete'): {
    file: string;
    args: string[];
  } {
    const helperPath = this.nativeHelperPath!;
    const helperArgs = this.buildHelperArgs(action);
    if (process.platform === 'win32' && /\.(?:mjs|cjs|js)$/i.test(helperPath)) {
      return { file: process.execPath, args: [helperPath, ...helperArgs] };
    }
    return { file: helperPath, args: helperArgs };
  }

  private logVaultDiagnostic(
    operation: 'read' | 'write',
    err: unknown,
    secret?: string,
  ): void {
    const e = err as ExecFileSyncError | undefined;
    const parts: string[] = [`backend=${this.storageBackend}`];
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
      if (secret) {
        safeDetail = safeDetail.split(secret).join('[REDACTED]');
      }
      const compact = safeDetail.replace(/\s+/g, ' ').slice(0, 240);
      if (compact) {
        parts.push(`detail=${compact}`);
      }
    }
    console.warn(`[gemini-key-vault] Vault ${operation} failed (${parts.join(', ')})`);
  }

  private readFromNativeHelper(): NativeHelperReadResult {
    if (!this.nativeHelperPath) return { status: 'not-found' };
    try {
      const { file, args } = this.resolveHelperInvocation('get');
      const out = execFileSync(file, args, {
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'pipe'],
        timeout: this.nativeHelperTimeoutMs,
        windowsHide: true,
      });
      const trimmed = out.trim();
      return trimmed.length > 0 ? { status: 'found', secret: trimmed } : { status: 'not-found' };
    } catch (err) {
      const e = err as ExecFileSyncError | undefined;
      if (e?.status === 2 && !e.signal && e.code !== 'ETIMEDOUT') {
        return { status: 'not-found' };
      }
      this.logVaultDiagnostic('read', err);
      return { status: 'error' };
    }
  }

  private readFromNativeHelperAsync(): Promise<NativeHelperReadResult> {
    if (!this.nativeHelperPath) return Promise.resolve({ status: 'not-found' });
    const { file, args } = this.resolveHelperInvocation('get');
    return new Promise<NativeHelperReadResult>((resolveResult) => {
      const child = execFile(
        file,
        args,
        {
          encoding: 'utf8',
          timeout: this.nativeHelperTimeoutMs,
          windowsHide: true,
        },
        (err, stdout, stderr) => {
          if (!err) {
            const trimmed = (stdout ?? '').trim();
            resolveResult(
              trimmed.length > 0 ? { status: 'found', secret: trimmed } : { status: 'not-found' },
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
          this.logVaultDiagnostic('read', diagErr);
          resolveResult({ status: 'error' });
        },
      );
      child.stdin?.end();
    });
  }

  private clearFailureBackoff(): void {
    this.consecutiveReadFailures = 0;
    this.nextRetryAtMs = 0;
  }

  private recordReadFailure(): void {
    this.consecutiveReadFailures += 1;
    const exponent = Math.min(this.consecutiveReadFailures - 1, 10);
    const delayMs = Math.min(this.failureBackoffMaxMs, this.failureBackoffBaseMs * 2 ** exponent);
    this.nextRetryAtMs = Date.now() + delayMs;
  }

  private writeToNativeHelper(secret: string): void {
    if (!this.nativeHelperPath) return;
    try {
      const { file, args } = this.resolveHelperInvocation('set');
      execFileSync(file, args, {
        input: secret,
        encoding: 'utf8',
        stdio: ['pipe', 'pipe', 'pipe'],
        timeout: this.nativeHelperTimeoutMs,
        windowsHide: true,
      });
    } catch (err) {
      this.logVaultDiagnostic('write', err, secret);
      const e = err as ExecFileSyncError | undefined;
      const isUnavailable =
        e?.code === 'ETIMEDOUT' || Boolean(e?.signal) || typeof e?.status !== 'number';
      if (isUnavailable) {
        throw new GeminiVaultError(
          'VAULT_UNAVAILABLE',
          'The system credential vault is temporarily unavailable. Unlock your system keychain or retry in a moment.',
        );
      }
      throw new GeminiVaultError(
        'VAULT_WRITE_FAILED',
        'Failed to save the Gemini API key to the system credential vault. Check vault permissions and try again.',
      );
    }
  }

  private deleteFromNativeHelper(): void {
    if (!this.nativeHelperPath) return;
    try {
      const { file, args } = this.resolveHelperInvocation('delete');
      execFileSync(file, args, {
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'pipe'],
        timeout: this.nativeHelperTimeoutMs,
        windowsHide: true,
      });
    } catch {
      // Treat already-deleted or unavailable helper as best-effort cleanup
    }
  }

  private readFromEnvelope(): EnvelopeReadResult {
    if (!this.envelopePath || !existsSync(this.envelopePath)) {
      return { found: false, secret: null };
    }
    try {
      if (this.vaultDir && existsSync(this.vaultDir)) {
        hardenVaultDirectory(this.vaultDir, this.vaultProtection);
      }
      hardenVaultFile(this.envelopePath, this.vaultProtection);
      const parsed = JSON.parse(
        readFileSync(this.envelopePath, 'utf8'),
      ) as EncryptedGeminiKeyEnvelope;
      if (parsed?.version === 1 && parsed.sealed?.alg === 'aes-256-gcm') {
        const decrypted = unsealSecret(parsed.sealed, this.getOrCreateMasterKey()).trim();
        if (decrypted.length > 0) {
          return {
            found: true,
            secret: decrypted,
            verifiedAt: typeof parsed.verifiedAt === 'number' ? parsed.verifiedAt : undefined,
          };
        }
      }
    } catch (err) {
      if (err instanceof WindowsVaultProtectionError) {
        throw err;
      }
      // Corrupt or unreadable envelope; treat as missing
    }
    return { found: false, secret: null };
  }

  private async readFromEnvelopeAsync(): Promise<EnvelopeReadResult> {
    if (!this.envelopePath || !existsSync(this.envelopePath)) {
      return { found: false, secret: null };
    }
    try {
      if (this.vaultDir && existsSync(this.vaultDir)) {
        await hardenVaultDirectoryAsync(this.vaultDir, this.vaultProtection);
      }
      await hardenVaultFileAsync(this.envelopePath, this.vaultProtection);
      const parsed = JSON.parse(
        await readFile(this.envelopePath, 'utf8'),
      ) as EncryptedGeminiKeyEnvelope;
      if (parsed?.version === 1 && parsed.sealed?.alg === 'aes-256-gcm') {
        const masterKey = await this.getOrCreateMasterKeyAsync();
        const decrypted = unsealSecret(parsed.sealed, masterKey).trim();
        if (decrypted.length > 0) {
          return {
            found: true,
            secret: decrypted,
            verifiedAt: typeof parsed.verifiedAt === 'number' ? parsed.verifiedAt : undefined,
          };
        }
      }
    } catch (err) {
      if (err instanceof WindowsVaultProtectionError) {
        throw err;
      }
      // Corrupt or unreadable envelope; treat as missing
    }
    return { found: false, secret: null };
  }

  private writeToEnvelope(secret: string, verifiedAt: number): void {
    if (!this.envelopePath || !this.vaultDir) {
      throw new GeminiVaultError(
        'VAULT_WRITE_FAILED',
        'Failed to save the Gemini API key to the local encrypted vault.',
      );
    }
    try {
      mkdirSync(this.vaultDir, { recursive: true, mode: 0o700 });
      hardenVaultDirectory(this.vaultDir, this.vaultProtection);
      const envelope: EncryptedGeminiKeyEnvelope = {
        version: 1,
        updatedAt: Date.now(),
        verifiedAt,
        sealed: sealSecret(secret, this.getOrCreateMasterKey()),
      };
      writeAtomicSecure(
        this.envelopePath,
        JSON.stringify(envelope, null, 2),
        this.vaultProtection,
      );
    } catch (err) {
      this.logVaultDiagnostic('write', err, secret);
      throw new GeminiVaultError(
        'VAULT_WRITE_FAILED',
        'Unable to save your Gemini API key to secure storage. Check disk space and permissions for the Hi0 data directory, then try again.',
      );
    }
  }

  private removeEnvelopeFile(): void {
    if (this.envelopePath && existsSync(this.envelopePath)) {
      try {
        rmSync(this.envelopePath, { force: true });
      } catch {
        // Ignore cleanup errors
      }
    }
  }

  private applyNativeReadResult(
    nativeResult: NativeHelperReadResult,
    preloadedLegacyEnvelope?: EnvelopeReadResult,
  ): void {
    if (nativeResult.status === 'found') {
      this.cachedSecret = nativeResult.secret;
      this.storageBackend = this.nativeBackend ?? 'windows-dpapi';
      this.loaded = true;
      this.clearFailureBackoff();
      return;
    }

    if (nativeResult.status === 'not-found') {
      const allowLegacyEnvelopeRead = this.nativeBackend === 'windows-dpapi';
      const envelope = allowLegacyEnvelopeRead
        ? (preloadedLegacyEnvelope ?? this.readFromEnvelope())
        : { found: false, secret: null };
      if (envelope.found && envelope.secret) {
        this.cachedSecret = envelope.secret;
        this.verifiedAt = envelope.verifiedAt;
        this.storageBackend = 'encrypted-vault';
      } else {
        this.cachedSecret = null;
        this.storageBackend = this.nativeBackend ?? 'macos-keychain';
      }
      this.loaded = true;
      this.clearFailureBackoff();
      return;
    }

    // Transient error / timeout / non-2 exit code: fail closed without latching `loaded`
    // and arm exponential backoff so subsequent reads do not hammer the native helper.
    this.cachedSecret = null;
    this.recordReadFailure();
  }

  /**
   * Non-blocking asynchronous vault refresh using `execFile`.
   * Pre-warms Windows SID and DPAPI master key asynchronously on encrypted-vault backends
   * and deduplicates concurrent callers via a single in-flight promise.
   */
  refreshAsync(): Promise<void> {
    if (this.loaded) {
      return Promise.resolve();
    }
    if (this.inFlightRefresh) {
      return this.inFlightRefresh;
    }
    const generation = this.stateGeneration;
    if (!this.nativeHelperPath) {
      const promise = (async () => {
        await this.prewarmWindowsVaultStateAsync();
        const envelope = await this.readFromEnvelopeAsync();
        if (this.loaded || generation !== this.stateGeneration) {
          return;
        }
        if (envelope.found && envelope.secret) {
          this.cachedSecret = envelope.secret;
          this.verifiedAt = envelope.verifiedAt;
        } else {
          this.cachedSecret = null;
        }
        this.loaded = true;
      })().finally(() => {
        if (this.inFlightRefresh === promise) {
          this.inFlightRefresh = null;
        }
      });
      this.inFlightRefresh = promise;
      return promise;
    }
    const promise = this.readFromNativeHelperAsync()
      .then(async (nativeResult) => {
        if (this.loaded || generation !== this.stateGeneration) {
          return;
        }
        const preloadedLegacyEnvelope =
          nativeResult.status === 'not-found' && this.nativeBackend === 'windows-dpapi'
            ? await this.readFromEnvelopeAsync()
            : undefined;
        if (this.loaded || generation !== this.stateGeneration) {
          return;
        }
        this.applyNativeReadResult(nativeResult, preloadedLegacyEnvelope);
      })
      .finally(() => {
        if (this.inFlightRefresh === promise) {
          this.inFlightRefresh = null;
        }
      });
    this.inFlightRefresh = promise;
    return promise;
  }

  /**
   * Starts non-blocking vault preloading (intended for hub startup).
   * Never rejects; transient native helper failures arm read backoff.
   */
  warmupAsync(): Promise<void> {
    return this.refreshAsync().catch(() => {});
  }

  /**
   * Awaits vault readiness up to a bounded timeout (default 3000ms, capped at `nativeHelperTimeoutMs`).
   * Respects existing failure backoff so broken native helpers are not hammered on every request.
   * Never rejects and never leaks timers.
   */
  async ensureLoadedAsync(timeoutMs?: number): Promise<boolean> {
    if (this.loaded) {
      return true;
    }
    const requestedTimeoutMs =
      typeof timeoutMs === 'number' && Number.isFinite(timeoutMs) && timeoutMs > 0
        ? timeoutMs
        : DEFAULT_ENSURE_LOADED_TIMEOUT_MS;
    const effectiveTimeoutMs = Math.min(requestedTimeoutMs, this.nativeHelperTimeoutMs);
    if (!this.nativeHelperPath) {
      await raceWithTimeout(this.refreshAsync(), effectiveTimeoutMs);
      return this.isLoaded();
    }
    if (
      !this.inFlightRefresh &&
      this.consecutiveReadFailures > 0 &&
      Date.now() < this.nextRetryAtMs
    ) {
      return false;
    }
    await raceWithTimeout(this.refreshAsync(), effectiveTimeoutMs);
    return this.isLoaded();
  }

  private ensureLoaded(): void {
    if (this.loaded) return;

    if (this.nativeHelperPath) {
      if (this.inFlightRefresh) {
        return;
      }
      if (this.consecutiveReadFailures > 0) {
        if (Date.now() < this.nextRetryAtMs) {
          return;
        }
        const generation = this.stateGeneration;
        void this.refreshAsync().catch((err) => {
          if (this.loaded || generation !== this.stateGeneration) {
            return;
          }
          this.logVaultDiagnostic('read', err);
          this.recordReadFailure();
        });
        return;
      }
      const nativeResult = this.readFromNativeHelper();
      this.applyNativeReadResult(nativeResult);
      return;
    }

    const envelope = this.readFromEnvelope();
    if (envelope.found && envelope.secret) {
      this.cachedSecret = envelope.secret;
      this.verifiedAt = envelope.verifiedAt;
    } else {
      this.cachedSecret = null;
    }
    this.loaded = true;
  }

  /**
   * Internal host-only secret getter. Never serialize the return value to HTTP responses or logs.
   */
  getKey(): string | null {
    this.ensureLoaded();
    return this.cachedSecret;
  }

  setKey(rawSecret: string, options: { verifiedAt?: number } = {}): GeminiKeyPublicStatus {
    const secret = rawSecret.trim();
    if (!secret) {
      return this.clearKey();
    }
    const verifiedAt = options.verifiedAt ?? Date.now();

    // Skip redundant write when the exact same secret is already stored in the active backend.
    if (
      this.loaded &&
      this.cachedSecret === secret &&
      (!this.nativeHelperPath || this.storageBackend === this.nativeBackend)
    ) {
      if (options.verifiedAt !== undefined) {
        this.verifiedAt = verifiedAt;
      }
      return this.getStatus();
    }

    if (this.nativeHelperPath) {
      this.writeToNativeHelper(secret);
      this.storageBackend = this.nativeBackend ?? 'windows-dpapi';
      this.removeEnvelopeFile();
    } else if (this.envelopePath && this.vaultDir) {
      this.writeToEnvelope(secret, verifiedAt);
      this.storageBackend = 'encrypted-vault';
    } else {
      this.storageBackend = 'memory';
    }

    this.stateGeneration += 1;
    this.cachedSecret = secret;
    this.verifiedAt = verifiedAt;
    this.loaded = true;
    this.clearFailureBackoff();
    return this.getStatus();
  }

  clearKey(): GeminiKeyPublicStatus {
    if (this.nativeHelperPath) {
      this.deleteFromNativeHelper();
    }
    this.removeEnvelopeFile();

    this.stateGeneration += 1;
    this.cachedSecret = null;
    this.verifiedAt = undefined;
    this.loaded = true;
    this.clearFailureBackoff();
    this.storageBackend = this.nativeBackend ?? (this.envelopePath ? 'encrypted-vault' : 'memory');
    return this.getStatus();
  }

  /**
   * Public, non-secret status projection safe to return over HTTP to the WebView.
   */
  getStatus(): GeminiKeyPublicStatus {
    const key = this.getKey();
    const configured = Boolean(key);
    const maskedKey = key ? maskApiKey(key) : undefined;
    return {
      configured,
      provider: 'gemini',
      storageBackend: this.storageBackend,
      ...(maskedKey ? { maskedKey } : {}),
      ...(configured && this.verifiedAt ? { verifiedAt: this.verifiedAt } : {}),
    };
  }

  /**
   * Returns a `ProviderSecretStore` adapter for `ManagedSessionStore` so that `'gemini'`
   * API keys are routed strictly through this vault and never written in plaintext to SQLite.
   */
  toProviderSecretStore(): ProviderSecretStore {
    return {
      isPersistent: this.storageBackend !== 'memory',
      isReady: () => this.isLoaded(),
      handles: (providerId) => providerId === 'gemini',
      get: (providerId) => (providerId === 'gemini' ? this.getKey() : null),
      set: (providerId, secret) => {
        if (providerId === 'gemini') {
          this.setKey(secret);
        }
      },
      delete: (providerId) => {
        if (providerId === 'gemini') {
          this.clearKey();
        }
      },
      listSecrets: () => {
        const key = this.getKey();
        return key ? [key] : [];
      },
    };
  }
}
