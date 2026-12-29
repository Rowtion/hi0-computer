import { existsSync, mkdirSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import type { ProviderOAuthSecretPair, ProviderSecretStore } from '@hi0/managed-agent';
import type { ManagedProviderId } from '@hi0/protocol';
import {
  GeminiVaultError,
  type GeminiKeyVault,
  type GeminiSecretStorageBackend,
} from './gemini-key-vault.js';
import {
  type AesGcmSealedBox,
  Base64MasterKeyLoader,
  type NativeHelperReadResult,
  NativeVaultHelperClient,
  VAULT_UNAVAILABLE_MESSAGE,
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

const VAULT_ACCOUNT_NAME = 'provider-secrets-v1';
const VAULT_AAD = Buffer.from('hi0-provider-secrets-vault:v1', 'utf8');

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
  private readonly vaultDir: string | null;
  private readonly envelopePath: string | null;
  private readonly masterKeyLoader: Base64MasterKeyLoader;
  private readonly nativeHelper: NativeVaultHelperClient;
  private readonly vaultProtection?: WindowsVaultProtectionRuntime;
  private storageBackend: GeminiSecretStorageBackend;
  private readonly geminiKeyVault?: GeminiKeyVault;
  private lastPersistedSerialized: string | null = null;
  private apiKeys = new Map<string, string>();
  private oauthTokens = new Map<string, ProviderOAuthSecretPair>();
  private loaded = false;
  private stateGeneration = 0;

  constructor(options: ProviderSecretVaultOptions = {}) {
    const baseDataDir = options.baseDataDir ? resolve(options.baseDataDir) : null;
    this.vaultDir = baseDataDir ? join(baseDataDir, 'vault') : null;
    this.envelopePath = this.vaultDir ? join(this.vaultDir, 'provider-secrets.enc.json') : null;
    const masterKeyPath = this.vaultDir ? join(this.vaultDir, 'provider-secrets.master.key') : null;
    this.geminiKeyVault = options.geminiKeyVault;
    this.vaultProtection = options.vaultProtection;

    this.masterKeyLoader = new Base64MasterKeyLoader({
      vaultDir: this.vaultDir,
      masterKeyPath,
      masterKeyOverride: options.masterKey,
      vaultProtection: options.vaultProtection,
    });
    this.nativeHelper = new NativeVaultHelperClient({
      accountName: VAULT_ACCOUNT_NAME,
      logPrefix: '[provider-secret-vault]',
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
    return this.loaded && (!this.geminiKeyVault || this.geminiKeyVault.isLoaded());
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
        return unsealAesGcmBox(parsed.sealed, this.masterKeyLoader.getOrCreate(), VAULT_AAD);
      }
    } catch (err) {
      if (err instanceof WindowsVaultProtectionError) {
        throw err;
      }
      // Corrupt or unreadable envelope
    }
    return null;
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
    options: { forMutation?: boolean } = {},
  ): void {
    if (nativeResult.status === 'found') {
      try {
        this.applyLoadedJson(nativeResult.value);
      } catch (err) {
        this.nativeHelper.logDiagnostic('read', err);
        this.nativeHelper.recordReadFailure();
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
      this.storageBackend = this.nativeHelper.backend ?? 'windows-dpapi';
      this.loaded = true;
      this.nativeHelper.clearFailureBackoff();
      return;
    }

    if (nativeResult.status === 'not-found') {
      const legacyJson =
        this.nativeHelper.backend === 'windows-dpapi' ? this.readFromEnvelope() : null;
      try {
        this.applyLoadedJson(legacyJson);
      } catch {
        this.applyLoadedJson(null);
      }
      this.storageBackend = legacyJson
        ? 'encrypted-vault'
        : (this.nativeHelper.backend ?? 'macos-keychain');
      this.loaded = true;
      this.nativeHelper.clearFailureBackoff();
      return;
    }

    // Transient native helper error / timeout / locked keychain:
    // NEVER latch `this.loaded = true`, and fail closed before mutating so an empty map
    // can never overwrite `provider-secrets-v1` and wipe other providers' credentials.
    this.nativeHelper.recordReadFailure();
    if (options.forMutation) {
      throw new GeminiVaultError('VAULT_UNAVAILABLE', VAULT_UNAVAILABLE_MESSAGE);
    }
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
   * Awaits readiness of both this vault and its linked `GeminiKeyVault` in parallel up to a
   * bounded timeout (default 3000ms, capped at `nativeHelperTimeoutMs`).
   * Respects existing failure backoff so broken native helpers are not hammered on every request.
   * Never rejects and never leaks timers.
   */
  ensureLoadedAsync(timeoutMs?: number): Promise<boolean> {
    return this.nativeHelper.ensureLoadedAsync({
      isSelfLoaded: () => this.loaded,
      isFullyLoaded: () => this.isLoaded(),
      onLocalLoad: () => this.ensureLoaded(),
      refreshSelf: () => this.refreshAsync(),
      extraTasks: (effectiveTimeoutMs) =>
        this.geminiKeyVault && !this.geminiKeyVault.isLoaded()
          ? [this.geminiKeyVault.ensureLoadedAsync(effectiveTimeoutMs)]
          : [],
      timeoutMs,
    });
  }

  private ensureLoaded(options: { forMutation?: boolean } = {}): void {
    if (this.loaded) return;

    if (this.nativeHelper.enabled) {
      const nativeResult = this.nativeHelper.readForSyncLoad({
        forMutation: options.forMutation,
        triggerAsyncRefresh: () => this.refreshAsync(),
      });
      if (nativeResult) {
        this.applyNativeReadResult(nativeResult, options);
      }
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
      if (this.nativeHelper.enabled) {
        this.nativeHelper.deleteSync({
          throwOnError: true,
          deleteFailedMessage:
            'Failed to delete provider credentials from the system credential vault.',
        });
        this.storageBackend = this.nativeHelper.backend ?? 'macos-keychain';
      }
      removeFileBestEffort(this.envelopePath);
      this.lastPersistedSerialized = null;
      this.stateGeneration += 1;
      this.nativeHelper.clearFailureBackoff();
      return;
    }

    const payload: SealedProviderSecretsPayload = {
      apiKeys: Object.fromEntries(this.apiKeys.entries()),
      oauth: Object.fromEntries(this.oauthTokens.entries()),
    };
    const serialized = JSON.stringify(payload);
    if (
      serialized === this.lastPersistedSerialized &&
      (!this.nativeHelper.enabled || this.storageBackend === this.nativeHelper.backend)
    ) {
      return;
    }

    if (this.nativeHelper.enabled) {
      this.nativeHelper.writeSync(serialized, {
        sensitiveSecrets: this.collectInMemorySecretValues(),
        writeFailedMessage:
          'Failed to save provider credentials to the system credential vault. Check vault permissions and try again.',
      });
      this.storageBackend = this.nativeHelper.backend ?? 'windows-dpapi';
      removeFileBestEffort(this.envelopePath);
    } else if (this.envelopePath && this.vaultDir) {
      try {
        mkdirSync(this.vaultDir, { recursive: true, mode: 0o700 });
        hardenVaultDirectory(this.vaultDir, this.vaultProtection);
        const envelope: EncryptedProviderSecretsEnvelope = {
          version: 1,
          updatedAt: Date.now(),
          sealed: sealAesGcmBox(serialized, this.masterKeyLoader.getOrCreate(), VAULT_AAD),
        };
        writeAtomicSecure(
          this.envelopePath,
          `${JSON.stringify(envelope, null, 2)}\n`,
          this.vaultProtection,
        );
      } catch (err) {
        this.nativeHelper.logDiagnostic('write', err, this.collectInMemorySecretValues());
        throw new GeminiVaultError(
          'VAULT_WRITE_FAILED',
          'Unable to save provider credentials to secure storage. Check disk space and permissions for the Hi0 data directory, then try again.',
        );
      }
    }
    this.lastPersistedSerialized = serialized;
    this.stateGeneration += 1;
    this.nativeHelper.clearFailureBackoff();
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
