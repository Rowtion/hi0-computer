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
import type { ProviderOAuthSecretPair, ProviderSecretStore } from '@hi0/managed-agent';
import type { ManagedProviderId } from '@hi0/protocol';
import { raceWithTimeout } from './async-timeout.js';
import {
  GeminiVaultError,
  type GeminiKeyVault,
  type GeminiSecretStorageBackend,
} from './gemini-key-vault.js';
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

interface AesGcmSealedBox {
  alg: 'aes-256-gcm';
  iv: string;
  tag: string;
  ciphertext: string;
}

interface SealedProviderSecretsPayload {
  apiKeys: Record<string, string>;
  oauth: Record<string, ProviderOAuthSecretPair>;
}

interface EncryptedProviderSecretsEnvelope {
  version: 1;
  updatedAt: number;
  sealed: AesGcmSealedBox;
}

interface ProviderSecretVaultOptions {
  /** Host data directory (e.g. `<baseDataDir>`). When omitted without native helper, operates strictly in memory. */
  baseDataDir?: string;
  /** Optional `GeminiKeyVault` instance so `'gemini'` API keys stay synchronized with `/api/gemini/key`. */
  geminiKeyVault?: GeminiKeyVault;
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

type NativeHelperReadResult =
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

const VAULT_ACCOUNT_NAME = 'provider-secrets-v1';
const VAULT_AAD = Buffer.from('hi0-provider-secrets-vault:v1', 'utf8');
const DEFAULT_NATIVE_HELPER_TIMEOUT_MS = 5_000;
const WINDOWS_DPAPI_HELPER_TIMEOUT_MS = 15_000;
const DEFAULT_ENSURE_LOADED_TIMEOUT_MS = 3_000;
const DEFAULT_FAILURE_BACKOFF_BASE_MS = 5_000;
const DEFAULT_FAILURE_BACKOFF_MAX_MS = 60_000;

function sealPayload(plaintext: string, key: Buffer): AesGcmSealedBox {
  const iv = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', key, iv);
  cipher.setAAD(VAULT_AAD);
  const encrypted = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final()]);
  const tag = cipher.getAuthTag();
  return {
    alg: 'aes-256-gcm',
    iv: iv.toString('base64'),
    tag: tag.toString('base64'),
    ciphertext: encrypted.toString('base64'),
  };
}

function unsealPayload(box: AesGcmSealedBox, key: Buffer): string {
  const decipher = createDecipheriv('aes-256-gcm', key, Buffer.from(box.iv, 'base64'));
  decipher.setAAD(VAULT_AAD);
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

function parseSealedPayload(rawJson: string): SealedProviderSecretsPayload {
  const parsed = JSON.parse(rawJson) as Partial<SealedProviderSecretsPayload>;
  const apiKeys: Record<string, string> = {};
  if (parsed?.apiKeys && typeof parsed.apiKeys === 'object') {
    for (const [providerId, value] of Object.entries(parsed.apiKeys)) {
      if (typeof value === 'string') {
        const trimmed = value.trim();
        if (trimmed) {
          apiKeys[providerId] = trimmed;
        }
      }
    }
  }
  const oauth: Record<string, ProviderOAuthSecretPair> = {};
  if (parsed?.oauth && typeof parsed.oauth === 'object') {
    for (const [providerId, pair] of Object.entries(parsed.oauth)) {
      if (pair && typeof pair === 'object' && typeof pair.accessToken === 'string') {
        const accessToken = pair.accessToken.trim();
        const refreshToken =
          typeof pair.refreshToken === 'string' && pair.refreshToken.trim()
            ? pair.refreshToken.trim()
            : undefined;
        if (accessToken) {
          oauth[providerId] = {
            accessToken,
            ...(refreshToken ? { refreshToken } : {}),
          };
        }
      }
    }
  }
  return { apiKeys, oauth };
}

/**
 * Multi-provider OS-vault-backed secret store for all BYOK API keys, custom relay API keys,
 * and OAuth access/refresh tokens.
 *
 * - Uses macOS Keychain (`mac-shell`) or Windows DPAPI (`win-shell`) when `HI0_SECRET_VAULT_HELPER` is configured.
 * - Falls back to AES-256-GCM encrypted storage (`<baseDataDir>/vault/provider-secrets.enc.json` + `0600` master key)
 *   on headless Linux / disk-backed environments without a native shell.
 * - Keeps `'gemini'` API keys synchronized with `GeminiKeyVault` when provided for `/api/gemini/key` compatibility.
 * - Never writes raw secrets in plaintext to SQLite or disk.
 */
export class ProviderSecretVault {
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
  private readonly geminiKeyVault?: GeminiKeyVault;
  private readonly masterKeyOverride?: Buffer;
  private readonly vaultProtection?: WindowsVaultProtectionRuntime;
  private cachedMasterKey?: Buffer;
  private lastPersistedSerialized: string | null = null;
  private apiKeys = new Map<string, string>();
  private oauthTokens = new Map<string, ProviderOAuthSecretPair>();
  private loaded = false;
  private nextRetryAtMs = 0;
  private consecutiveReadFailures = 0;
  private inFlightRefresh: Promise<void> | null = null;
  private stateGeneration = 0;

  constructor(options: ProviderSecretVaultOptions = {}) {
    this.baseDataDir = options.baseDataDir ? resolve(options.baseDataDir) : null;
    this.vaultDir = this.baseDataDir ? join(this.baseDataDir, 'vault') : null;
    this.envelopePath = this.vaultDir ? join(this.vaultDir, 'provider-secrets.enc.json') : null;
    this.masterKeyPath = this.vaultDir ? join(this.vaultDir, 'provider-secrets.master.key') : null;
    this.geminiKeyVault = options.geminiKeyVault;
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
    return this.loaded && (!this.geminiKeyVault || this.geminiKeyVault.isLoaded());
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
    operation: 'read' | 'write' | 'delete',
    err: unknown,
    sensitiveSecrets: string[] = [],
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
    console.warn(`[provider-secret-vault] Vault ${operation} failed (${parts.join(', ')})`);
  }

  private collectInMemorySecretValues(): string[] {
    const out: string[] = [];
    for (const val of this.apiKeys.values()) {
      if (val) out.push(val);
    }
    for (const pair of this.oauthTokens.values()) {
      if (pair.accessToken) out.push(pair.accessToken);
      if (pair.refreshToken) out.push(pair.refreshToken);
    }
    return out;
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
      return trimmed.length > 0 ? { status: 'found', payload: trimmed } : { status: 'not-found' };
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

  private writeToNativeHelper(serializedPayload: string): void {
    if (!this.nativeHelperPath) return;
    try {
      const { file, args } = this.resolveHelperInvocation('set');
      execFileSync(file, args, {
        input: serializedPayload,
        encoding: 'utf8',
        stdio: ['pipe', 'pipe', 'pipe'],
        timeout: this.nativeHelperTimeoutMs,
        windowsHide: true,
      });
    } catch (err) {
      this.logVaultDiagnostic('write', err, this.collectInMemorySecretValues());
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
        'Failed to save provider credentials to the system credential vault. Check vault permissions and try again.',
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
    } catch (err) {
      this.logVaultDiagnostic('delete', err);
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
        'Failed to delete provider credentials from the system credential vault.',
      );
    }
  }

  private readFromEnvelope(): string | null {
    if (!this.envelopePath || !existsSync(this.envelopePath)) return null;
    try {
      if (this.vaultDir && existsSync(this.vaultDir)) {
        hardenVaultDirectory(this.vaultDir, this.vaultProtection);
      }
      hardenVaultFile(this.envelopePath, this.vaultProtection);
      const parsed = JSON.parse(
        readFileSync(this.envelopePath, 'utf8'),
      ) as EncryptedProviderSecretsEnvelope;
      if (parsed?.version === 1 && parsed.sealed?.alg === 'aes-256-gcm') {
        return unsealPayload(parsed.sealed, this.getOrCreateMasterKey());
      }
    } catch (err) {
      if (err instanceof WindowsVaultProtectionError) {
        throw err;
      }
      // Corrupt or unreadable envelope
    }
    return null;
  }

  private async readFromEnvelopeAsync(): Promise<string | null> {
    if (!this.envelopePath || !existsSync(this.envelopePath)) return null;
    try {
      if (this.vaultDir && existsSync(this.vaultDir)) {
        await hardenVaultDirectoryAsync(this.vaultDir, this.vaultProtection);
      }
      await hardenVaultFileAsync(this.envelopePath, this.vaultProtection);
      const parsed = JSON.parse(
        await readFile(this.envelopePath, 'utf8'),
      ) as EncryptedProviderSecretsEnvelope;
      if (parsed?.version === 1 && parsed.sealed?.alg === 'aes-256-gcm') {
        const masterKey = await this.getOrCreateMasterKeyAsync();
        return unsealPayload(parsed.sealed, masterKey);
      }
    } catch (err) {
      if (err instanceof WindowsVaultProtectionError) {
        throw err;
      }
      // Corrupt or unreadable envelope
    }
    return null;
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

  private applyLoadedJson(rawJson: string | null): void {
    if (!rawJson) {
      this.apiKeys = new Map();
      this.oauthTokens = new Map();
      this.lastPersistedSerialized = null;
      return;
    }
    const payload = parseSealedPayload(rawJson);
    this.apiKeys = new Map(Object.entries(payload.apiKeys));
    this.oauthTokens = new Map(Object.entries(payload.oauth));
    this.lastPersistedSerialized = JSON.stringify({
      apiKeys: Object.fromEntries(this.apiKeys.entries()),
      oauth: Object.fromEntries(this.oauthTokens.entries()),
    });
  }

  private applyNativeReadResult(
    nativeResult: NativeHelperReadResult,
    options: { forMutation?: boolean; preloadedLegacyJson?: string | null } = {},
  ): void {
    if (nativeResult.status === 'found') {
      try {
        this.applyLoadedJson(nativeResult.payload);
      } catch (err) {
        this.logVaultDiagnostic('read', err);
        this.recordReadFailure();
        if (options.forMutation) {
          throw new GeminiVaultError(
            'VAULT_WRITE_FAILED',
            'Existing provider credential vault data could not be decoded safely.',
          );
        }
        this.apiKeys = new Map();
        this.oauthTokens = new Map();
        return;
      }
      this.storageBackend = this.nativeBackend ?? 'windows-dpapi';
      this.loaded = true;
      this.clearFailureBackoff();
      return;
    }

    if (nativeResult.status === 'not-found') {
      const legacyJson =
        this.nativeBackend === 'windows-dpapi'
          ? (options.preloadedLegacyJson !== undefined
              ? options.preloadedLegacyJson
              : this.readFromEnvelope())
          : null;
      try {
        this.applyLoadedJson(legacyJson);
      } catch {
        this.applyLoadedJson(null);
      }
      this.storageBackend = legacyJson
        ? 'encrypted-vault'
        : (this.nativeBackend ?? 'macos-keychain');
      this.loaded = true;
      this.clearFailureBackoff();
      return;
    }

    // Transient native helper error / timeout / locked keychain:
    // NEVER latch `this.loaded = true`, and fail closed before mutating so an empty map
    // can never overwrite `provider-secrets-v1` and wipe other providers' credentials.
    this.recordReadFailure();
    if (options.forMutation) {
      throw new GeminiVaultError(
        'VAULT_UNAVAILABLE',
        'The system credential vault is temporarily unavailable. Unlock your system keychain or retry in a moment.',
      );
    }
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
        const rawJson = await this.readFromEnvelopeAsync();
        if (this.loaded || generation !== this.stateGeneration) {
          return;
        }
        try {
          this.applyLoadedJson(rawJson);
        } catch {
          this.applyLoadedJson(null);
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
        const preloadedLegacyJson =
          nativeResult.status === 'not-found' && this.nativeBackend === 'windows-dpapi'
            ? await this.readFromEnvelopeAsync()
            : undefined;
        if (this.loaded || generation !== this.stateGeneration) {
          return;
        }
        this.applyNativeReadResult(nativeResult, { preloadedLegacyJson });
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
   * Awaits readiness of both this vault and its linked `GeminiKeyVault` in parallel up to a
   * bounded timeout (default 3000ms, capped at `nativeHelperTimeoutMs`).
   * Respects existing failure backoff so broken native helpers are not hammered on every request.
   * Never rejects and never leaks timers.
   */
  async ensureLoadedAsync(timeoutMs?: number): Promise<boolean> {
    if (this.isLoaded()) {
      return true;
    }
    const requestedTimeoutMs =
      typeof timeoutMs === 'number' && Number.isFinite(timeoutMs) && timeoutMs > 0
        ? timeoutMs
        : DEFAULT_ENSURE_LOADED_TIMEOUT_MS;
    const effectiveTimeoutMs = Math.min(requestedTimeoutMs, this.nativeHelperTimeoutMs);

    const tasks: Array<Promise<unknown>> = [];
    if (!this.loaded) {
      if (!this.nativeHelperPath) {
        tasks.push(this.refreshAsync());
      } else if (
        this.inFlightRefresh ||
        this.consecutiveReadFailures === 0 ||
        Date.now() >= this.nextRetryAtMs
      ) {
        tasks.push(this.refreshAsync());
      }
    }
    if (this.geminiKeyVault && !this.geminiKeyVault.isLoaded()) {
      tasks.push(this.geminiKeyVault.ensureLoadedAsync(effectiveTimeoutMs));
    }

    if (tasks.length === 0) {
      return this.isLoaded();
    }

    await raceWithTimeout(Promise.all(tasks), effectiveTimeoutMs);
    return this.isLoaded();
  }

  private ensureLoaded(options: { forMutation?: boolean } = {}): void {
    if (this.loaded) return;

    if (this.nativeHelperPath) {
      if (!options.forMutation) {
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
      }

      const nativeResult = this.readFromNativeHelper();
      this.applyNativeReadResult(nativeResult, options);
      return;
    }

    try {
      this.applyLoadedJson(this.readFromEnvelope());
    } catch (err) {
      if (err instanceof WindowsVaultProtectionError) {
        throw err;
      }
      this.applyLoadedJson(null);
    }
    this.loaded = true;
  }

  private persist(): void {
    const isEmpty = this.apiKeys.size === 0 && this.oauthTokens.size === 0;
    if (isEmpty) {
      if (this.nativeHelperPath) {
        this.deleteFromNativeHelper();
        this.storageBackend = this.nativeBackend ?? 'macos-keychain';
      }
      this.removeEnvelopeFile();
      this.lastPersistedSerialized = null;
      this.stateGeneration += 1;
      this.clearFailureBackoff();
      return;
    }

    const payload: SealedProviderSecretsPayload = {
      apiKeys: Object.fromEntries(this.apiKeys.entries()),
      oauth: Object.fromEntries(this.oauthTokens.entries()),
    };
    const serialized = JSON.stringify(payload);
    if (
      serialized === this.lastPersistedSerialized &&
      (!this.nativeHelperPath || this.storageBackend === this.nativeBackend)
    ) {
      return;
    }

    if (this.nativeHelperPath) {
      this.writeToNativeHelper(serialized);
      this.storageBackend = this.nativeBackend ?? 'windows-dpapi';
      this.removeEnvelopeFile();
    } else if (this.envelopePath && this.vaultDir) {
      try {
        mkdirSync(this.vaultDir, { recursive: true, mode: 0o700 });
        hardenVaultDirectory(this.vaultDir, this.vaultProtection);
        const envelope: EncryptedProviderSecretsEnvelope = {
          version: 1,
          updatedAt: Date.now(),
          sealed: sealPayload(serialized, this.getOrCreateMasterKey()),
        };
        writeAtomicSecure(
          this.envelopePath,
          `${JSON.stringify(envelope, null, 2)}\n`,
          this.vaultProtection,
        );
      } catch (err) {
        this.logVaultDiagnostic('write', err, this.collectInMemorySecretValues());
        throw new GeminiVaultError(
          'VAULT_WRITE_FAILED',
          'Unable to save provider credentials to secure storage. Check disk space and permissions for the Hi0 data directory, then try again.',
        );
      }
    }
    this.lastPersistedSerialized = serialized;
    this.stateGeneration += 1;
    this.clearFailureBackoff();
  }

  getApiKey(providerId: ManagedProviderId): string | null {
    if (providerId === 'gemini' && this.geminiKeyVault) {
      return this.geminiKeyVault.getKey();
    }
    this.ensureLoaded();
    return this.apiKeys.get(providerId) ?? null;
  }

  setApiKey(providerId: ManagedProviderId, rawSecret: string): void {
    const secret = rawSecret.trim();
    if (!secret) {
      this.deleteApiKey(providerId);
      return;
    }
    if (providerId === 'gemini' && this.geminiKeyVault) {
      this.geminiKeyVault.setKey(secret);
      return;
    }
    this.ensureLoaded({ forMutation: true });
    const prev = this.apiKeys.get(providerId);
    this.apiKeys.set(providerId, secret);
    try {
      this.persist();
    } catch (err) {
      if (prev === undefined) this.apiKeys.delete(providerId);
      else this.apiKeys.set(providerId, prev);
      throw err;
    }
  }

  deleteApiKey(providerId: ManagedProviderId): void {
    if (providerId === 'gemini' && this.geminiKeyVault) {
      this.geminiKeyVault.clearKey();
      return;
    }
    this.ensureLoaded({ forMutation: true });
    const prev = this.apiKeys.get(providerId);
    if (prev !== undefined && this.apiKeys.delete(providerId)) {
      try {
        this.persist();
      } catch (err) {
        this.apiKeys.set(providerId, prev);
        throw err;
      }
    }
  }

  getOAuth(providerId: ManagedProviderId): ProviderOAuthSecretPair | null {
    this.ensureLoaded();
    const pair = this.oauthTokens.get(providerId);
    if (!pair) return null;
    return {
      accessToken: pair.accessToken,
      ...(pair.refreshToken ? { refreshToken: pair.refreshToken } : {}),
    };
  }

  setOAuth(providerId: ManagedProviderId, tokens: ProviderOAuthSecretPair): void {
    const accessToken = tokens.accessToken.trim();
    if (!accessToken) {
      this.deleteOAuth(providerId);
      return;
    }
    const refreshToken = tokens.refreshToken?.trim() || undefined;
    this.ensureLoaded({ forMutation: true });
    const prev = this.oauthTokens.get(providerId);
    this.oauthTokens.set(providerId, {
      accessToken,
      ...(refreshToken ? { refreshToken } : {}),
    });
    try {
      this.persist();
    } catch (err) {
      if (prev === undefined) this.oauthTokens.delete(providerId);
      else this.oauthTokens.set(providerId, prev);
      throw err;
    }
  }

  deleteOAuth(providerId: ManagedProviderId): void {
    this.ensureLoaded({ forMutation: true });
    const prev = this.oauthTokens.get(providerId);
    if (prev !== undefined && this.oauthTokens.delete(providerId)) {
      try {
        this.persist();
      } catch (err) {
        this.oauthTokens.set(providerId, prev);
        throw err;
      }
    }
  }

  listSecrets(): string[] {
    this.ensureLoaded();
    const secrets = new Set<string>();
    const geminiKey = this.geminiKeyVault?.getKey()?.trim();
    if (geminiKey) {
      secrets.add(geminiKey);
    }
    for (const key of this.apiKeys.values()) {
      const trimmed = key.trim();
      if (trimmed) secrets.add(trimmed);
    }
    for (const pair of this.oauthTokens.values()) {
      const access = pair.accessToken.trim();
      if (access) secrets.add(access);
      const refresh = pair.refreshToken?.trim();
      if (refresh) secrets.add(refresh);
    }
    return [...secrets];
  }

  toProviderSecretStore(): ProviderSecretStore {
    return {
      isPersistent: this.storageBackend !== 'memory',
      isReady: () => this.isLoaded(),
      handles: () => true,
      get: (providerId) => this.getApiKey(providerId),
      set: (providerId, secret) => {
        this.setApiKey(providerId, secret);
      },
      delete: (providerId) => {
        this.deleteApiKey(providerId);
      },
      getOAuth: (providerId) => this.getOAuth(providerId),
      setOAuth: (providerId, tokens) => {
        this.setOAuth(providerId, tokens);
      },
      deleteOAuth: (providerId) => {
        this.deleteOAuth(providerId);
      },
      listSecrets: () => this.listSecrets(),
    };
  }
}
