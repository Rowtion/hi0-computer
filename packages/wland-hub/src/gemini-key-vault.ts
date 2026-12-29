import { existsSync, mkdirSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import {
  extractModelInfosFromPayload,
  maskApiKey,
  type ProviderSecretStore,
} from '@hi0/managed-agent';
import type { ManagedModelInfo } from '@hi0/protocol';
import { proxyFetch } from './proxy-fetch.js';
import { redactSecretText } from './redaction.js';
import {
  type AesGcmSealedBox,
  Base64MasterKeyLoader,
  type NativeHelperReadResult,
  NativeVaultHelperClient,
  removeFileBestEffort,
  sealAesGcmBox,
  unsealAesGcmBox,
} from './vault-storage.js';
import {
  hardenVaultDirectory,
  hardenVaultFile,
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

interface EnvelopeReadResult {
  found: boolean;
  secret: string | null;
  verifiedAt?: number;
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

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  timer.unref?.();

  try {
    const res = await fetchFn(endpoint, {
      method: 'GET',
      headers: {
        Accept: 'application/json',
        'x-goog-api-key': apiKey,
      },
      signal: controller.signal,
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
      err instanceof Error && (err.name === 'AbortError' || err.message.includes('aborted'));
    return {
      ok: false,
      code: 'NETWORK_ERROR',
      status: 502,
      error: isAbort
        ? 'Connection to the Gemini API timed out. Check your internet connection or proxy settings and retry.'
        : 'Unable to reach the Gemini API. Check your internet connection or proxy settings and retry.',
      latencyMs,
    };
  } finally {
    clearTimeout(timer);
  }
}

/**
 * OS-vault-backed secret store for the user's Gemini BYOK API key.
 * - Uses macOS Keychain (`mac-shell`) or Windows DPAPI (`win-shell`) when `HI0_SECRET_VAULT_HELPER` is configured.
 * - Falls back to AES-256-GCM encrypted storage (`<baseDataDir>/vault/gemini-key.enc.json` + `0600` key) when on disk without a native shell.
 * - Never writes the raw Gemini API key in plaintext to disk or returns it in public status snapshots.
 */
export class GeminiKeyVault {
  private readonly vaultDir: string | null;
  private readonly envelopePath: string | null;
  private readonly masterKeyLoader: Base64MasterKeyLoader;
  private readonly nativeHelper: NativeVaultHelperClient;
  private readonly vaultProtection?: WindowsVaultProtectionRuntime;
  private storageBackend: GeminiSecretStorageBackend;
  private cachedSecret: string | null = null;
  private verifiedAt: number | undefined = undefined;
  private loaded = false;
  private stateGeneration = 0;

  constructor(options: GeminiKeyVaultOptions = {}) {
    const baseDataDir = options.baseDataDir ? resolve(options.baseDataDir) : null;
    this.vaultDir = baseDataDir ? join(baseDataDir, 'vault') : null;
    this.envelopePath = this.vaultDir ? join(this.vaultDir, 'gemini-key.enc.json') : null;
    const masterKeyPath = this.vaultDir ? join(this.vaultDir, 'gemini-key.master.key') : null;
    this.vaultProtection = options.vaultProtection;

    this.masterKeyLoader = new Base64MasterKeyLoader({
      vaultDir: this.vaultDir,
      masterKeyPath,
      masterKeyOverride: options.masterKey,
      vaultProtection: options.vaultProtection,
    });
    this.nativeHelper = new NativeVaultHelperClient({
      accountName: VAULT_ACCOUNT_NAME,
      logPrefix: '[gemini-key-vault]',
      baseDataDir,
      nativeHelperPath: options.nativeHelperPath,
      nativeBackend: options.nativeBackend,
      nativeHelperTimeoutMs: options.nativeHelperTimeoutMs,
      failureBackoffBaseMs: options.failureBackoffBaseMs,
      failureBackoffMaxMs: options.failureBackoffMaxMs,
      getStorageBackend: () => this.storageBackend,
      createError: (code, message) => new GeminiVaultError(code, message),
    });
    this.storageBackend =
      this.nativeHelper.backend ?? (this.envelopePath ? 'encrypted-vault' : 'memory');
  }

  getStorageBackend(): GeminiSecretStorageBackend {
    return this.storageBackend;
  }

  isLoaded(): boolean {
    return this.loaded;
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
        const decrypted = unsealAesGcmBox(
          parsed.sealed,
          this.masterKeyLoader.getOrCreate(),
        ).trim();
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
        sealed: sealAesGcmBox(secret, this.masterKeyLoader.getOrCreate()),
      };
      writeAtomicSecure(
        this.envelopePath,
        JSON.stringify(envelope, null, 2),
        this.vaultProtection,
      );
    } catch (err) {
      this.nativeHelper.logDiagnostic('write', err, [secret]);
      throw new GeminiVaultError(
        'VAULT_WRITE_FAILED',
        'Unable to save your Gemini API key to secure storage. Check disk space and permissions for the Hi0 data directory, then try again.',
      );
    }
  }

  private applyNativeReadResult(nativeResult: NativeHelperReadResult): void {
    if (nativeResult.status === 'found') {
      this.cachedSecret = nativeResult.value;
      this.storageBackend = this.nativeHelper.backend ?? 'windows-dpapi';
      this.loaded = true;
      this.nativeHelper.clearFailureBackoff();
      return;
    }

    if (nativeResult.status === 'not-found') {
      const allowLegacyEnvelopeRead = this.nativeHelper.backend === 'windows-dpapi';
      const envelope = allowLegacyEnvelopeRead
        ? this.readFromEnvelope()
        : { found: false, secret: null };
      if (envelope.found && envelope.secret) {
        this.cachedSecret = envelope.secret;
        this.verifiedAt = envelope.verifiedAt;
        this.storageBackend = 'encrypted-vault';
      } else {
        this.cachedSecret = null;
        this.storageBackend = this.nativeHelper.backend ?? 'macos-keychain';
      }
      this.loaded = true;
      this.nativeHelper.clearFailureBackoff();
      return;
    }

    // Transient error / timeout / non-2 exit code: fail closed without latching `loaded`
    // and arm exponential backoff so subsequent reads do not hammer the native helper.
    this.cachedSecret = null;
    this.nativeHelper.recordReadFailure();
  }

  /**
   * Non-blocking asynchronous vault refresh using `execFile`.
   * Deduplicates concurrent callers via a single in-flight promise.
   */
  refreshAsync(): Promise<void> {
    return this.nativeHelper.refreshAsync({
      isLoaded: () => this.loaded,
      getGeneration: () => this.stateGeneration,
      onLocalLoad: () => this.ensureLoaded(),
      onNativeResult: (nativeResult) => this.applyNativeReadResult(nativeResult),
    });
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
  ensureLoadedAsync(timeoutMs?: number): Promise<boolean> {
    return this.nativeHelper.ensureLoadedAsync({
      isSelfLoaded: () => this.loaded,
      onLocalLoad: () => this.ensureLoaded(),
      refreshSelf: () => this.refreshAsync(),
      timeoutMs,
    });
  }

  private ensureLoaded(): void {
    if (this.loaded) return;

    if (this.nativeHelper.enabled) {
      const nativeResult = this.nativeHelper.readForSyncLoad({
        triggerAsyncRefresh: () => this.refreshAsync(),
      });
      if (nativeResult) {
        this.applyNativeReadResult(nativeResult);
      }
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
      (!this.nativeHelper.enabled || this.storageBackend === this.nativeHelper.backend)
    ) {
      if (options.verifiedAt !== undefined) {
        this.verifiedAt = verifiedAt;
      }
      return this.getStatus();
    }

    if (this.nativeHelper.enabled) {
      this.nativeHelper.writeSync(secret, {
        sensitiveSecrets: [secret],
        writeFailedMessage:
          'Failed to save the Gemini API key to the system credential vault. Check vault permissions and try again.',
      });
      this.storageBackend = this.nativeHelper.backend ?? 'windows-dpapi';
      removeFileBestEffort(this.envelopePath);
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
    this.nativeHelper.clearFailureBackoff();
    return this.getStatus();
  }

  clearKey(): GeminiKeyPublicStatus {
    if (this.nativeHelper.enabled) {
      this.nativeHelper.deleteSync({ throwOnError: false });
    }
    removeFileBestEffort(this.envelopePath);

    this.stateGeneration += 1;
    this.cachedSecret = null;
    this.verifiedAt = undefined;
    this.loaded = true;
    this.nativeHelper.clearFailureBackoff();
    this.storageBackend =
      this.nativeHelper.backend ?? (this.envelopePath ? 'encrypted-vault' : 'memory');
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
