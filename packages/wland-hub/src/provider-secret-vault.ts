import { createHash, randomBytes } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, rmSync } from 'node:fs';
import { join, resolve } from 'node:path';
import type { ProviderOAuthSecretPair, ProviderSecretStore } from '@hi0/managed-agent';
import type { ManagedProviderId } from '@hi0/protocol';
import {
  GeminiVaultError,
  type GeminiKeyVault,
  type GeminiSecretStorageBackend,
} from './gemini-key-vault.js';
import {
  NativeSecretVaultTransport,
  type NativeHelperReadResult,
  type NativeSecretVaultBackend,
} from './native-secret-vault-transport.js';
import {
  type AesGcmSealedBox,
  loadOrCreateBase64MasterKey,
  safeChmod,
  sealAes256Gcm,
  unsealAes256Gcm,
  writeAtomicSecure,
} from './secret-vault-primitives.js';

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
  private readonly baseDataDir: string | null;
  private readonly vaultDir: string | null;
  private readonly envelopePath: string | null;
  private readonly masterKeyPath: string | null;
  private readonly nativeTransport: NativeSecretVaultTransport;
  private storageBackend: GeminiSecretStorageBackend;
  private readonly geminiKeyVault?: GeminiKeyVault;
  private readonly masterKeyOverride?: Buffer;
  private cachedMasterKey?: Buffer;
  private lastPersistedSerialized: string | null = null;
  private apiKeys = new Map<string, string>();
  private oauthTokens = new Map<string, ProviderOAuthSecretPair>();
  private loaded = false;
  private inFlightRefresh: Promise<void> | null = null;
  private stateGeneration = 0;

  constructor(options: ProviderSecretVaultOptions = {}) {
    this.baseDataDir = options.baseDataDir ? resolve(options.baseDataDir) : null;
    this.vaultDir = this.baseDataDir ? join(this.baseDataDir, 'vault') : null;
    this.envelopePath = this.vaultDir ? join(this.vaultDir, 'provider-secrets.enc.json') : null;
    this.masterKeyPath = this.vaultDir ? join(this.vaultDir, 'provider-secrets.master.key') : null;
    this.geminiKeyVault = options.geminiKeyVault;
    this.masterKeyOverride = options.masterKey;

    this.nativeTransport = new NativeSecretVaultTransport({
      accountName: VAULT_ACCOUNT_NAME,
      logPrefix: 'provider-secret-vault',
      writeErrorMessage:
        'Failed to save provider credentials to the system credential vault. Check vault permissions and try again.',
      deleteErrorMessage:
        'Failed to delete provider credentials from the system credential vault.',
      bestEffortDelete: false,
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
      this.cachedMasterKey = loadOrCreateBase64MasterKey(this.vaultDir, this.masterKeyPath);
      return this.cachedMasterKey;
    }

    this.cachedMasterKey = randomBytes(32);
    return this.cachedMasterKey;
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
      safeChmod(this.envelopePath, 0o600);
      const parsed = JSON.parse(
        readFileSync(this.envelopePath, 'utf8'),
      ) as EncryptedProviderSecretsEnvelope;
      if (parsed?.version === 1 && parsed.sealed?.alg === 'aes-256-gcm') {
        return unsealAes256Gcm(parsed.sealed, this.getOrCreateMasterKey(), VAULT_AAD);
      }
    } catch {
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
    options: { forMutation?: boolean } = {},
  ): void {
    if (nativeResult.status === 'found') {
      try {
        this.applyLoadedJson(nativeResult.payload);
      } catch (err) {
        this.nativeTransport.logDiagnostic('read', err, { backend: this.storageBackend });
        this.nativeTransport.recordReadFailure();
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
      this.storageBackend = this.nativeTransport.backend ?? 'windows-dpapi';
      this.loaded = true;
      this.nativeTransport.clearFailureBackoff();
      return;
    }

    if (nativeResult.status === 'not-found') {
      const legacyJson =
        this.nativeTransport.backend === 'windows-dpapi' ? this.readFromEnvelope() : null;
      try {
        this.applyLoadedJson(legacyJson);
      } catch {
        this.applyLoadedJson(null);
      }
      this.storageBackend = legacyJson
        ? 'encrypted-vault'
        : (this.nativeTransport.backend ?? 'macos-keychain');
      this.loaded = true;
      this.nativeTransport.clearFailureBackoff();
      return;
    }

    // Transient native helper error / timeout / locked keychain:
    // NEVER latch `this.loaded = true`, and fail closed before mutating so an empty map
    // can never overwrite `provider-secrets-v1` and wipe other providers' credentials.
    this.nativeTransport.recordReadFailure();
    if (options.forMutation) {
      throw new GeminiVaultError(
        'VAULT_UNAVAILABLE',
        'The system credential vault is temporarily unavailable. Unlock your system keychain or retry in a moment.',
      );
    }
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

  private ensureLoaded(options: { forMutation?: boolean } = {}): void {
    if (this.loaded) return;

    if (this.nativeTransport.isEnabled) {
      if (!options.forMutation) {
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
      }

      const nativeResult = this.nativeTransport.readSync(this.storageBackend);
      this.applyNativeReadResult(nativeResult, options);
      return;
    }

    try {
      this.applyLoadedJson(this.readFromEnvelope());
    } catch {
      this.applyLoadedJson(null);
    }
    this.loaded = true;
  }

  private persist(): void {
    const isEmpty = this.apiKeys.size === 0 && this.oauthTokens.size === 0;
    if (isEmpty) {
      if (this.nativeTransport.isEnabled) {
        this.nativeTransport.deleteSync(this.storageBackend);
        this.storageBackend = this.nativeTransport.backend ?? 'macos-keychain';
      }
      this.removeEnvelopeFile();
      this.lastPersistedSerialized = null;
      this.stateGeneration += 1;
      this.nativeTransport.clearFailureBackoff();
      return;
    }

    const payload: SealedProviderSecretsPayload = {
      apiKeys: Object.fromEntries(this.apiKeys.entries()),
      oauth: Object.fromEntries(this.oauthTokens.entries()),
    };
    const serialized = JSON.stringify(payload);
    if (
      serialized === this.lastPersistedSerialized &&
      (!this.nativeTransport.isEnabled || this.storageBackend === this.nativeTransport.backend)
    ) {
      return;
    }

    if (this.nativeTransport.isEnabled) {
      this.nativeTransport.writeSync(serialized, {
        backend: this.storageBackend,
        sensitiveSecrets: this.collectInMemorySecretValues(),
      });
      this.storageBackend = this.nativeTransport.backend ?? 'windows-dpapi';
      this.removeEnvelopeFile();
    } else if (this.envelopePath && this.vaultDir) {
      try {
        mkdirSync(this.vaultDir, { recursive: true, mode: 0o700 });
        safeChmod(this.vaultDir, 0o700);
        const envelope: EncryptedProviderSecretsEnvelope = {
          version: 1,
          updatedAt: Date.now(),
          sealed: sealAes256Gcm(serialized, this.getOrCreateMasterKey(), VAULT_AAD),
        };
        writeAtomicSecure(this.envelopePath, `${JSON.stringify(envelope, null, 2)}\n`);
      } catch (err) {
        this.nativeTransport.logDiagnostic('write', err, {
          backend: this.storageBackend,
          sensitiveSecrets: this.collectInMemorySecretValues(),
        });
        throw new GeminiVaultError(
          'VAULT_WRITE_FAILED',
          'Unable to save provider credentials to secure storage. Check disk space and permissions for the Hi0 data directory, then try again.',
        );
      }
    }
    this.lastPersistedSerialized = serialized;
    this.stateGeneration += 1;
    this.nativeTransport.clearFailureBackoff();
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
