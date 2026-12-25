import { execFileSync } from 'node:child_process';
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
import { join, resolve } from 'node:path';
import type { ProviderOAuthSecretPair, ProviderSecretStore } from '@hi0/managed-agent';
import type { ManagedProviderId } from '@hi0/protocol';
import type { GeminiKeyVault, GeminiSecretStorageBackend } from './gemini-key-vault.js';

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

export interface ProviderSecretVaultOptions {
  /** Host data directory (e.g. `<baseDataDir>`). When omitted without native helper, operates strictly in memory. */
  baseDataDir?: string;
  /** Optional `GeminiKeyVault` instance so `'gemini'` API keys stay synchronized with `/api/gemini/key`. */
  geminiKeyVault?: GeminiKeyVault;
  /** Optional native OS vault helper binary (`mac-shell` Keychain or `win-shell` DPAPI). Defaults to `HI0_SECRET_VAULT_HELPER`. */
  nativeHelperPath?: string;
  /** Optional explicit backend label (`macos-keychain` | `windows-dpapi`). Defaults to `HI0_SECRET_VAULT_BACKEND` or platform inference. */
  nativeBackend?: 'macos-keychain' | 'windows-dpapi';
  /** Optional 32-byte master key override for deterministic testing of the encrypted vault fallback. */
  masterKey?: Buffer;
}

const VAULT_ACCOUNT_NAME = 'provider-secrets-v1';
const VAULT_AAD = Buffer.from('hi0-provider-secrets-vault:v1', 'utf8');

function safeChmod(targetPath: string, mode: number): void {
  if (process.platform === 'win32') return;
  try {
    chmodSync(targetPath, mode);
  } catch {
    // Best-effort POSIX permission hardening
  }
}

function writeAtomicSecure(filePath: string, data: string | Buffer): void {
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
  private readonly storageBackend: GeminiSecretStorageBackend;
  private readonly geminiKeyVault?: GeminiKeyVault;
  private readonly masterKeyOverride?: Buffer;
  private cachedMasterKey?: Buffer;
  private apiKeys = new Map<string, string>();
  private oauthTokens = new Map<string, ProviderOAuthSecretPair>();
  private loaded = false;

  constructor(options: ProviderSecretVaultOptions = {}) {
    this.baseDataDir = options.baseDataDir ? resolve(options.baseDataDir) : null;
    this.vaultDir = this.baseDataDir ? join(this.baseDataDir, 'vault') : null;
    this.envelopePath = this.vaultDir ? join(this.vaultDir, 'provider-secrets.enc.json') : null;
    this.masterKeyPath = this.vaultDir ? join(this.vaultDir, 'provider-secrets.master.key') : null;
    this.geminiKeyVault = options.geminiKeyVault;
    this.masterKeyOverride = options.masterKey;

    const envHelper = options.nativeHelperPath ?? process.env.HI0_SECRET_VAULT_HELPER?.trim() ?? '';
    if (envHelper && existsSync(envHelper)) {
      this.nativeHelperPath = envHelper;
      this.storageBackend = resolveNativeBackend(options.nativeBackend);
    } else {
      this.nativeHelperPath = null;
      this.storageBackend = this.envelopePath ? 'encrypted-vault' : 'memory';
    }
  }

  getStorageBackend(): GeminiSecretStorageBackend {
    return this.storageBackend;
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

  private buildHelperArgs(action: 'get' | 'set' | 'delete'): string[] {
    const args = ['--hi0-vault', action, VAULT_ACCOUNT_NAME];
    if (this.baseDataDir) {
      args.push('--data-dir', this.baseDataDir);
    }
    return args;
  }

  private readFromNativeHelper(): string | null {
    if (!this.nativeHelperPath) return null;
    try {
      const out = execFileSync(this.nativeHelperPath, this.buildHelperArgs('get'), {
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'pipe'],
        timeout: 5_000,
      });
      const trimmed = out.trim();
      return trimmed.length > 0 ? trimmed : null;
    } catch {
      return null;
    }
  }

  private writeToNativeHelper(serializedPayload: string): void {
    if (!this.nativeHelperPath) return;
    execFileSync(this.nativeHelperPath, this.buildHelperArgs('set'), {
      input: serializedPayload,
      encoding: 'utf8',
      stdio: ['pipe', 'pipe', 'pipe'],
      timeout: 5_000,
    });
  }

  private deleteFromNativeHelper(): void {
    if (!this.nativeHelperPath) return;
    try {
      execFileSync(this.nativeHelperPath, this.buildHelperArgs('delete'), {
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'pipe'],
        timeout: 5_000,
      });
    } catch {
      // Treat already-deleted as success
    }
  }

  private ensureLoaded(): void {
    if (this.loaded) return;
    this.loaded = true;

    let rawJson: string | null = null;

    if (this.nativeHelperPath) {
      rawJson = this.readFromNativeHelper();
    } else if (this.envelopePath && existsSync(this.envelopePath)) {
      try {
        safeChmod(this.envelopePath, 0o600);
        const parsed = JSON.parse(
          readFileSync(this.envelopePath, 'utf8'),
        ) as EncryptedProviderSecretsEnvelope;
        if (parsed?.version === 1 && parsed.sealed?.alg === 'aes-256-gcm') {
          rawJson = unsealPayload(parsed.sealed, this.getOrCreateMasterKey());
        }
      } catch {
        rawJson = null;
      }
    }

    if (!rawJson) return;

    try {
      const payload = parseSealedPayload(rawJson);
      this.apiKeys = new Map(Object.entries(payload.apiKeys));
      this.oauthTokens = new Map(Object.entries(payload.oauth));
    } catch {
      this.apiKeys = new Map();
      this.oauthTokens = new Map();
    }
  }

  private persist(): void {
    const isEmpty = this.apiKeys.size === 0 && this.oauthTokens.size === 0;
    if (isEmpty) {
      if (this.nativeHelperPath) {
        this.deleteFromNativeHelper();
      }
      if (this.envelopePath && existsSync(this.envelopePath)) {
        try {
          rmSync(this.envelopePath, { force: true });
        } catch {
          // Ignore cleanup errors
        }
      }
      return;
    }

    const payload: SealedProviderSecretsPayload = {
      apiKeys: Object.fromEntries(this.apiKeys.entries()),
      oauth: Object.fromEntries(this.oauthTokens.entries()),
    };
    const serialized = JSON.stringify(payload);

    if (this.nativeHelperPath) {
      this.writeToNativeHelper(serialized);
    } else if (this.envelopePath && this.vaultDir) {
      mkdirSync(this.vaultDir, { recursive: true, mode: 0o700 });
      safeChmod(this.vaultDir, 0o700);
      const envelope: EncryptedProviderSecretsEnvelope = {
        version: 1,
        updatedAt: Date.now(),
        sealed: sealPayload(serialized, this.getOrCreateMasterKey()),
      };
      writeAtomicSecure(this.envelopePath, `${JSON.stringify(envelope, null, 2)}\n`);
    }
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
    this.ensureLoaded();
    this.apiKeys.set(providerId, secret);
    this.persist();
  }

  deleteApiKey(providerId: ManagedProviderId): void {
    if (providerId === 'gemini' && this.geminiKeyVault) {
      this.geminiKeyVault.clearKey();
      return;
    }
    this.ensureLoaded();
    if (this.apiKeys.delete(providerId)) {
      this.persist();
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
    this.ensureLoaded();
    this.oauthTokens.set(providerId, {
      accessToken,
      ...(refreshToken ? { refreshToken } : {}),
    });
    this.persist();
  }

  deleteOAuth(providerId: ManagedProviderId): void {
    this.ensureLoaded();
    if (this.oauthTokens.delete(providerId)) {
      this.persist();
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
