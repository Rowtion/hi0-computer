import { createHash, randomBytes } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, rmSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { maskApiKey, type ProviderSecretStore } from '@hi0/managed-agent';
import {
  GeminiVaultError,
  type GeminiVaultErrorCode,
  NativeSecretVaultTransport,
  type NativeHelperReadResult,
  type NativeSecretVaultBackend,
} from './native-secret-vault-transport.js';
import { redactSecretText } from './redaction.js';
import {
  type AesGcmSealedBox,
  loadOrCreateBase64MasterKey,
  safeChmod,
  sealAes256Gcm,
  unsealAes256Gcm,
  writeAtomicSecure,
} from './secret-vault-primitives.js';

export { GeminiVaultError, type GeminiVaultErrorCode };

export type GeminiSecretStorageBackend =
  | 'macos-keychain'
  | 'windows-dpapi'
  | 'encrypted-vault'
  | 'memory';

export type GeminiKeyValidationErrorCode =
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

export interface GeminiKeyVaultOptions {
  /** Host data directory (e.g. `<baseDataDir>`). When omitted without native helper, operates strictly in memory. */
  baseDataDir?: string;
  /** Optional native OS vault helper binary (`mac-shell` Keychain or `win-shell` DPAPI). Defaults to `HI0_SECRET_VAULT_HELPER`. */
  nativeHelperPath?: string;
  /** Optional explicit backend label (`macos-keychain` | `windows-dpapi`). Defaults to `HI0_SECRET_VAULT_BACKEND` or platform inference. */
  nativeBackend?: NativeSecretVaultBackend;
  /** Optional timeout override in milliseconds for native OS vault helper invocations (default 5000ms, 15000ms for Windows DPAPI). */
  nativeHelperTimeoutMs?: number;
  /** Optional initial exponential backoff delay in milliseconds after a failed native helper read (default 5000ms). */
  failureBackoffBaseMs?: number;
  /** Optional maximum exponential backoff delay in milliseconds after repeated failed native helper reads (default 60000ms). */
  failureBackoffMaxMs?: number;
  /** Optional 32-byte master key override for deterministic testing of the encrypted vault fallback. */
  masterKey?: Buffer;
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

  const fetchFn = options.fetchImpl ?? fetch;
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
      return {
        ok: true,
        latencyMs,
        modelsCount,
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
  private readonly baseDataDir: string | null;
  private readonly vaultDir: string | null;
  private readonly envelopePath: string | null;
  private readonly masterKeyPath: string | null;
  private readonly nativeTransport: NativeSecretVaultTransport;
  private storageBackend: GeminiSecretStorageBackend;
  private masterKeyOverride?: Buffer;
  private cachedMasterKey?: Buffer;
  private cachedSecret: string | null = null;
  private verifiedAt: number | undefined = undefined;
  private loaded = false;
  private inFlightRefresh: Promise<void> | null = null;
  private stateGeneration = 0;

  constructor(options: GeminiKeyVaultOptions = {}) {
    this.baseDataDir = options.baseDataDir ? resolve(options.baseDataDir) : null;
    this.vaultDir = this.baseDataDir ? join(this.baseDataDir, 'vault') : null;
    this.envelopePath = this.vaultDir ? join(this.vaultDir, 'gemini-key.enc.json') : null;
    this.masterKeyPath = this.vaultDir ? join(this.vaultDir, 'gemini-key.master.key') : null;
    this.masterKeyOverride = options.masterKey;

    this.nativeTransport = new NativeSecretVaultTransport({
      accountName: VAULT_ACCOUNT_NAME,
      logPrefix: 'gemini-key-vault',
      writeErrorMessage:
        'Failed to save the Gemini API key to the system credential vault. Check vault permissions and try again.',
      bestEffortDelete: true,
      baseDataDir: this.baseDataDir,
      nativeHelperPath: options.nativeHelperPath,
      nativeBackend: options.nativeBackend,
      nativeHelperTimeoutMs: options.nativeHelperTimeoutMs,
      failureBackoffBaseMs: options.failureBackoffBaseMs,
      failureBackoffMaxMs: options.failureBackoffMaxMs,
    });
    this.storageBackend =
      this.nativeTransport.backend ?? (this.envelopePath ? 'encrypted-vault' : 'memory');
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
      this.cachedMasterKey = loadOrCreateBase64MasterKey(this.vaultDir, this.masterKeyPath);
      return this.cachedMasterKey;
    }

    this.cachedMasterKey = randomBytes(32);
    return this.cachedMasterKey;
  }

  private readFromEnvelope(): EnvelopeReadResult {
    if (!this.envelopePath || !existsSync(this.envelopePath)) {
      return { found: false, secret: null };
    }
    try {
      safeChmod(this.envelopePath, 0o600);
      const parsed = JSON.parse(
        readFileSync(this.envelopePath, 'utf8'),
      ) as EncryptedGeminiKeyEnvelope;
      if (parsed?.version === 1 && parsed.sealed?.alg === 'aes-256-gcm') {
        const decrypted = unsealAes256Gcm(parsed.sealed, this.getOrCreateMasterKey()).trim();
        if (decrypted.length > 0) {
          return {
            found: true,
            secret: decrypted,
            verifiedAt: typeof parsed.verifiedAt === 'number' ? parsed.verifiedAt : undefined,
          };
        }
      }
    } catch {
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
      safeChmod(this.vaultDir, 0o700);
      const envelope: EncryptedGeminiKeyEnvelope = {
        version: 1,
        updatedAt: Date.now(),
        verifiedAt,
        sealed: sealAes256Gcm(secret, this.getOrCreateMasterKey()),
      };
      writeAtomicSecure(this.envelopePath, JSON.stringify(envelope, null, 2));
    } catch (err) {
      this.nativeTransport.logDiagnostic('write', err, {
        backend: this.storageBackend,
        sensitiveSecrets: [secret],
      });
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

  private applyNativeReadResult(nativeResult: NativeHelperReadResult): void {
    if (nativeResult.status === 'found') {
      this.cachedSecret = nativeResult.payload;
      this.storageBackend = this.nativeTransport.backend ?? 'windows-dpapi';
      this.loaded = true;
      this.nativeTransport.clearFailureBackoff();
      return;
    }

    if (nativeResult.status === 'not-found') {
      const allowLegacyEnvelopeRead = this.nativeTransport.backend === 'windows-dpapi';
      const envelope = allowLegacyEnvelopeRead
        ? this.readFromEnvelope()
        : { found: false, secret: null };
      if (envelope.found && envelope.secret) {
        this.cachedSecret = envelope.secret;
        this.verifiedAt = envelope.verifiedAt;
        this.storageBackend = 'encrypted-vault';
      } else {
        this.cachedSecret = null;
        this.storageBackend = this.nativeTransport.backend ?? 'macos-keychain';
      }
      this.loaded = true;
      this.nativeTransport.clearFailureBackoff();
      return;
    }

    // Transient error / timeout / non-2 exit code: fail closed without latching `loaded`
    // and arm exponential backoff so subsequent reads do not hammer the native helper.
    this.cachedSecret = null;
    this.nativeTransport.recordReadFailure();
  }

  /**
   * Non-blocking asynchronous vault refresh using `execFile`.
   * Deduplicates concurrent callers via a single in-flight promise.
   */
  refreshAsync(): Promise<void> {
    if (this.loaded) {
      return Promise.resolve();
    }
    if (!this.nativeTransport.isEnabled) {
      this.ensureLoaded();
      return Promise.resolve();
    }
    if (this.inFlightRefresh) {
      return this.inFlightRefresh;
    }
    const generation = this.stateGeneration;
    const promise = this.nativeTransport
      .readAsync(this.storageBackend)
      .then((nativeResult) => {
        if (this.loaded || generation !== this.stateGeneration) {
          return;
        }
        this.applyNativeReadResult(nativeResult);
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

  private ensureLoaded(): void {
    if (this.loaded) return;

    if (this.nativeTransport.isEnabled) {
      if (this.inFlightRefresh) {
        return;
      }
      if (this.nativeTransport.hasReadFailure()) {
        if (this.nativeTransport.isInBackoffWindow()) {
          return;
        }
        void this.refreshAsync();
        return;
      }
      const nativeResult = this.nativeTransport.readSync(this.storageBackend);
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
      (!this.nativeTransport.isEnabled || this.storageBackend === this.nativeTransport.backend)
    ) {
      if (options.verifiedAt !== undefined) {
        this.verifiedAt = verifiedAt;
      }
      return this.getStatus();
    }

    if (this.nativeTransport.isEnabled) {
      this.nativeTransport.writeSync(secret, {
        backend: this.storageBackend,
        sensitiveSecrets: [secret],
      });
      this.storageBackend = this.nativeTransport.backend ?? 'windows-dpapi';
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
    this.nativeTransport.clearFailureBackoff();
    return this.getStatus();
  }

  clearKey(): GeminiKeyPublicStatus {
    if (this.nativeTransport.isEnabled) {
      this.nativeTransport.deleteSync(this.storageBackend);
    }
    this.removeEnvelopeFile();

    this.stateGeneration += 1;
    this.cachedSecret = null;
    this.verifiedAt = undefined;
    this.loaded = true;
    this.nativeTransport.clearFailureBackoff();
    this.storageBackend =
      this.nativeTransport.backend ?? (this.envelopePath ? 'encrypted-vault' : 'memory');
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
