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
import { maskApiKey, type ProviderSecretStore } from '@hi0/managed-agent';
import { redactSecretText } from './redaction.js';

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

export interface GeminiKeyVaultOptions {
  /** Host data directory (e.g. `<baseDataDir>`). When omitted without native helper, operates strictly in memory. */
  baseDataDir?: string;
  /** Optional native OS vault helper binary (`mac-shell` Keychain or `win-shell` DPAPI). Defaults to `HI0_SECRET_VAULT_HELPER`. */
  nativeHelperPath?: string;
  /** Optional explicit backend label (`macos-keychain` | `windows-dpapi`). Defaults to `HI0_SECRET_VAULT_BACKEND` or platform inference. */
  nativeBackend?: 'macos-keychain' | 'windows-dpapi';
  /** Optional timeout override in milliseconds for native OS vault helper invocations. */
  nativeHelperTimeoutMs?: number;
  /** Optional 32-byte master key override for deterministic testing of the encrypted vault fallback. */
  masterKey?: Buffer;
}

const VAULT_ACCOUNT_NAME = 'gemini-api-key';
const DEFAULT_GEMINI_API_BASE = 'https://generativelanguage.googleapis.com';
const VALIDATION_TIMEOUT_MS = 12_000;
const DEFAULT_NATIVE_HELPER_TIMEOUT_MS = 5_000;
const WINDOWS_DPAPI_HELPER_TIMEOUT_MS = 15_000;

type NativeHelperReadResult =
  | { status: 'found'; secret: string }
  | { status: 'missing' }
  | { status: 'error'; error: unknown };

interface EnvelopeReadResult {
  found: boolean;
  secret: string | null;
  verifiedAt?: number;
}

function writeAtomicSecure(filePath: string, data: string | Buffer): void {
  const tmpPath = `${filePath}.${process.pid}.${Date.now()}.tmp`;
  writeFileSync(tmpPath, data, { mode: 0o600 });
  if (process.platform !== 'win32') {
    try {
      chmodSync(tmpPath, 0o600);
    } catch {
      // Ignore on filesystems without POSIX modes
    }
  }
  renameSync(tmpPath, filePath);
  if (process.platform !== 'win32') {
    try {
      chmodSync(filePath, 0o600);
    } catch {
      // Ignore
    }
  }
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
  private readonly nativeHelperPath: string | null;
  private readonly nativeBackend: 'macos-keychain' | 'windows-dpapi' | null;
  private readonly nativeHelperTimeoutMs: number;
  private storageBackend: GeminiSecretStorageBackend;
  private masterKeyOverride?: Buffer;
  private cachedMasterKey?: Buffer;
  private cachedSecret: string | null = null;
  private verifiedAt: number | undefined = undefined;
  private loaded = false;

  constructor(options: GeminiKeyVaultOptions = {}) {
    this.baseDataDir = options.baseDataDir ? resolve(options.baseDataDir) : null;
    this.vaultDir = this.baseDataDir ? join(this.baseDataDir, 'vault') : null;
    this.envelopePath = this.vaultDir ? join(this.vaultDir, 'gemini-key.enc.json') : null;
    this.masterKeyPath = this.vaultDir ? join(this.vaultDir, 'gemini-key.master.key') : null;
    this.masterKeyOverride = options.masterKey;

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
    this.nativeHelperTimeoutMs =
      typeof options.nativeHelperTimeoutMs === 'number' && options.nativeHelperTimeoutMs > 0
        ? options.nativeHelperTimeoutMs
        : defaultTimeoutMs;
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
      if (existsSync(this.masterKeyPath)) {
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

  private readFromNativeHelper(): NativeHelperReadResult {
    if (!this.nativeHelperPath) return { status: 'missing' };
    try {
      const out = execFileSync(this.nativeHelperPath, this.buildHelperArgs('get'), {
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'pipe'],
        timeout: this.nativeHelperTimeoutMs,
      });
      const trimmed = out.trim();
      return trimmed.length > 0 ? { status: 'found', secret: trimmed } : { status: 'missing' };
    } catch (err) {
      const execErr = err as { status?: number | null; code?: string; signal?: string | null };
      if (execErr.status === 2 && !execErr.signal && execErr.code !== 'ETIMEDOUT') {
        return { status: 'missing' };
      }
      return { status: 'error', error: err };
    }
  }

  private writeToNativeHelper(secret: string): void {
    if (!this.nativeHelperPath) return;
    execFileSync(this.nativeHelperPath, this.buildHelperArgs('set'), {
      input: secret,
      encoding: 'utf8',
      stdio: ['pipe', 'pipe', 'pipe'],
      timeout: this.nativeHelperTimeoutMs,
    });
  }

  private deleteFromNativeHelper(): void {
    if (!this.nativeHelperPath) return;
    try {
      execFileSync(this.nativeHelperPath, this.buildHelperArgs('delete'), {
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'pipe'],
        timeout: this.nativeHelperTimeoutMs,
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
    } catch {
      // Corrupt or unreadable envelope; treat as missing
    }
    return { found: false, secret: null };
  }

  private writeToEnvelope(secret: string, verifiedAt: number): void {
    if (!this.envelopePath || !this.vaultDir) {
      throw new Error('Encrypted file vault path is not configured.');
    }
    mkdirSync(this.vaultDir, { recursive: true, mode: 0o700 });
    const envelope: EncryptedGeminiKeyEnvelope = {
      version: 1,
      updatedAt: Date.now(),
      verifiedAt,
      sealed: sealSecret(secret, this.getOrCreateMasterKey()),
    };
    writeAtomicSecure(this.envelopePath, JSON.stringify(envelope, null, 2));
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

  private ensureLoaded(): void {
    if (this.loaded) return;

    if (this.nativeHelperPath) {
      const nativeResult = this.readFromNativeHelper();
      if (nativeResult.status === 'found') {
        this.cachedSecret = nativeResult.secret;
        this.storageBackend = this.nativeBackend ?? 'windows-dpapi';
        this.loaded = true;
        return;
      }

      const envelope = this.readFromEnvelope();
      if (nativeResult.status === 'missing') {
        if (envelope.found && envelope.secret) {
          this.cachedSecret = envelope.secret;
          this.verifiedAt = envelope.verifiedAt;
          this.storageBackend = 'encrypted-vault';
        } else {
          this.cachedSecret = null;
          this.storageBackend = this.nativeBackend ?? 'windows-dpapi';
        }
        this.loaded = true;
        return;
      }

      // Transient error / timeout / non-2 exit code: leave `loaded = false` so subsequent reads retry.
      // Still serve any existing encrypted-vault fallback secret if present.
      if (envelope.found && envelope.secret) {
        this.cachedSecret = envelope.secret;
        this.verifiedAt = envelope.verifiedAt;
        this.storageBackend = 'encrypted-vault';
      } else {
        this.cachedSecret = null;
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
      (!this.nativeHelperPath || this.storageBackend === this.nativeBackend)
    ) {
      if (options.verifiedAt !== undefined) {
        this.verifiedAt = verifiedAt;
      }
      return this.getStatus();
    }

    if (this.nativeHelperPath) {
      let nativeError: unknown = null;
      let wroteNative = false;
      try {
        this.writeToNativeHelper(secret);
        wroteNative = true;
      } catch (err) {
        nativeError = err;
      }

      if (wroteNative) {
        this.storageBackend = this.nativeBackend ?? 'windows-dpapi';
        this.removeEnvelopeFile();
      } else if (this.envelopePath && this.vaultDir) {
        this.writeToEnvelope(secret, verifiedAt);
        this.storageBackend = 'encrypted-vault';
      } else {
        throw nativeError instanceof Error
          ? nativeError
          : new Error('Failed to write secret to native OS vault helper.');
      }
    } else if (this.envelopePath && this.vaultDir) {
      this.writeToEnvelope(secret, verifiedAt);
      this.storageBackend = 'encrypted-vault';
    } else {
      this.storageBackend = 'memory';
    }

    this.cachedSecret = secret;
    this.verifiedAt = verifiedAt;
    this.loaded = true;
    return this.getStatus();
  }

  clearKey(): GeminiKeyPublicStatus {
    if (this.nativeHelperPath) {
      this.deleteFromNativeHelper();
    }
    this.removeEnvelopeFile();

    this.cachedSecret = null;
    this.verifiedAt = undefined;
    this.loaded = true;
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
    };
  }
}
