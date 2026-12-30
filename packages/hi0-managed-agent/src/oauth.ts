import type { FxFetch } from 'libfx';
import type { ManagedOAuthCredentials } from './types.js';
import { createAbortError } from './runtime-utils.js';

export type ManagedOAuthProviderId = 'codex' | 'grok';
export type ManagedOAuthFlowMode = 'pkce' | 'device';
type ManagedOAuthWriteSource = 'sign_in' | 'refresh';
type ManagedOAuthOperation = 'start' | 'complete' | 'refresh';

export const UNSUPPORTED_UNOFFICIAL_OAUTH_ERROR_CODE = 'UNOFFICIAL_OAUTH_UNSUPPORTED' as const;

const CODEX_RECOMMENDED_PATH =
  'Use an official OpenAI API key, or run external Codex inside the isolated Hi0 container via official `codex app-server`.';
const GROK_RECOMMENDED_PATH =
  'Use an official xAI API key (or another official provider API key) instead of unofficial consumer OAuth.';
const DEFAULT_RECOMMENDED_PATH =
  'Use an official provider API key (Google Gemini, OpenAI, Anthropic, xAI, or Vercel AI Gateway), or run external Codex inside the isolated Hi0 container via official `codex app-server`.';

function buildUnsupportedOAuthMessage(
  providerId: ManagedOAuthProviderId | 'unknown',
  operation: ManagedOAuthOperation,
): { message: string; recommendedPath: string } {
  if (providerId === 'codex') {
    return {
      message: `Unofficial third-party ChatGPT/Codex OAuth (${operation}) has been removed. ${CODEX_RECOMMENDED_PATH}`,
      recommendedPath: CODEX_RECOMMENDED_PATH,
    };
  }
  if (providerId === 'grok') {
    return {
      message: `Unofficial third-party Grok OAuth (${operation}) has been removed. ${GROK_RECOMMENDED_PATH}`,
      recommendedPath: GROK_RECOMMENDED_PATH,
    };
  }
  return {
    message: `Unofficial third-party OAuth (${operation}) has been removed. ${DEFAULT_RECOMMENDED_PATH}`,
    recommendedPath: DEFAULT_RECOMMENDED_PATH,
  };
}

/**
 * Structured error thrown when a caller attempts to initiate, complete, or refresh
 * removed unofficial third-party OAuth flows (`libfx/chatgpt` or `libfx/grok`).
 */
export class UnsupportedManagedOAuthError extends Error {
  readonly code = UNSUPPORTED_UNOFFICIAL_OAUTH_ERROR_CODE;
  readonly statusCode = 410 as const;
  readonly providerId: ManagedOAuthProviderId | 'unknown';
  readonly operation: ManagedOAuthOperation;
  readonly recommendedPath: string;

  constructor(
    providerId: ManagedOAuthProviderId | 'unknown',
    operation: ManagedOAuthOperation,
  ) {
    const { message, recommendedPath } = buildUnsupportedOAuthMessage(providerId, operation);
    super(message);
    this.name = 'UnsupportedManagedOAuthError';
    this.providerId = providerId;
    this.operation = operation;
    this.recommendedPath = recommendedPath;
  }
}

const DEFAULT_OAUTH_REFRESH_WINDOW_MS = 5 * 60_000;

function isNewerOrEqualCredentials(
  candidate: ManagedOAuthCredentials,
  current: ManagedOAuthCredentials,
): boolean {
  if (
    typeof candidate.expiresAt === 'number' &&
    Number.isFinite(candidate.expiresAt) &&
    typeof current.expiresAt === 'number' &&
    Number.isFinite(current.expiresAt)
  ) {
    return candidate.expiresAt >= current.expiresAt;
  }
  return true;
}

function pickPreferredCredentials(
  primary: ManagedOAuthCredentials | null | undefined,
  secondary: ManagedOAuthCredentials | null | undefined,
): ManagedOAuthCredentials | null {
  const hasPrimary = Boolean(primary?.accessToken);
  const hasSecondary = Boolean(secondary?.accessToken);
  if (hasPrimary && hasSecondary) {
    const p = primary!;
    const s = secondary!;
    if (
      typeof p.expiresAt === 'number' &&
      Number.isFinite(p.expiresAt) &&
      typeof s.expiresAt === 'number' &&
      Number.isFinite(s.expiresAt)
    ) {
      return s.expiresAt > p.expiresAt ? s : p;
    }
    return p;
  }
  if (hasPrimary) return primary!;
  if (hasSecondary) return secondary!;
  return null;
}

interface ManagedOAuthRefreshCoordinatorOptions {
  fetchImpl?: typeof fetch | FxFetch;
  timeoutMs?: number;
  refreshWindowMs?: number;
  cacheCredentials?: boolean;
  loadCredentials?: (
    providerId: ManagedOAuthProviderId,
  ) =>
    | ManagedOAuthCredentials
    | null
    | undefined
    | Promise<ManagedOAuthCredentials | null | undefined>;
  onCredentialsRefreshed?: (
    providerId: ManagedOAuthProviderId,
    credentials: ManagedOAuthCredentials,
  ) => void | Promise<void>;
}

/**
 * Credential state coordinator retained for legacy credential cleanup and
 * explicit fail-closed rejection of removed unofficial third-party OAuth
 * flows (`codex` / `grok`).
 */
export class ManagedOAuthRefreshCoordinator {
  private readonly refreshWindowMs: number;
  private readonly cacheCredentials: boolean;
  private readonly cached = new Map<ManagedOAuthProviderId, ManagedOAuthCredentials>();
  private readonly clearedProviders = new Set<ManagedOAuthProviderId>();
  private readonly listeners = new Set<
    (providerId: ManagedOAuthProviderId, credentials: ManagedOAuthCredentials | null) => void
  >();

  constructor(options: ManagedOAuthRefreshCoordinatorOptions = {}) {
    this.refreshWindowMs = Math.max(0, options.refreshWindowMs ?? DEFAULT_OAUTH_REFRESH_WINDOW_MS);
    this.cacheCredentials = options.cacheCredentials !== false;
  }

  private notify(
    providerId: ManagedOAuthProviderId,
    credentials: ManagedOAuthCredentials | null,
  ): void {
    for (const listener of this.listeners) {
      try {
        listener(providerId, credentials);
      } catch (err) {
        const reason = err instanceof Error ? err.message : String(err);
        console.warn(
          `[hi0-oauth] subscriber listener failed for provider "${providerId}": ${reason}`,
        );
      }
    }
  }

  subscribe(
    listener: (
      providerId: ManagedOAuthProviderId,
      credentials: ManagedOAuthCredentials | null,
    ) => void,
  ): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  getCredentials(providerId: ManagedOAuthProviderId): ManagedOAuthCredentials | null {
    if (!this.cacheCredentials) return null;
    return this.cached.get(providerId) ?? null;
  }

  getPreferredCredentials(
    providerId: ManagedOAuthProviderId,
    fallback?: ManagedOAuthCredentials | null,
  ): ManagedOAuthCredentials | null {
    return pickPreferredCredentials(this.getCredentials(providerId), fallback);
  }

  needsRefresh(credentials: ManagedOAuthCredentials, now = Date.now()): boolean {
    return (
      Boolean(credentials.refreshToken) &&
      typeof credentials.expiresAt === 'number' &&
      Number.isFinite(credentials.expiresAt) &&
      credentials.expiresAt - now <= this.refreshWindowMs
    );
  }

  setCredentials(
    providerId: ManagedOAuthProviderId,
    credentials: ManagedOAuthCredentials,
    options: { source?: ManagedOAuthWriteSource } = {},
  ): boolean {
    const source = options.source ?? 'sign_in';
    if (source === 'sign_in') {
      this.clearedProviders.delete(providerId);
      if (this.cacheCredentials) {
        this.cached.set(providerId, credentials);
      }
      this.notify(providerId, credentials);
      return true;
    }

    if (this.clearedProviders.has(providerId)) {
      return false;
    }
    const existing = this.cacheCredentials ? this.cached.get(providerId) : undefined;
    if (existing && !isNewerOrEqualCredentials(credentials, existing)) {
      return false;
    }
    if (this.cacheCredentials) {
      this.cached.set(providerId, credentials);
    }
    this.notify(providerId, credentials);
    return true;
  }

  clearCredentials(providerId: ManagedOAuthProviderId): void {
    this.clearedProviders.add(providerId);
    this.cached.delete(providerId);
    this.notify(providerId, null);
  }

  async resolveCredentials(
    providerId: ManagedOAuthProviderId,
    _fallbackCredentials?: ManagedOAuthCredentials | null,
    options: {
      forceRefresh?: boolean;
      fetchImpl?: typeof fetch | FxFetch;
      signal?: AbortSignal;
      timeoutMs?: number;
    } = {},
  ): Promise<{ credentials: ManagedOAuthCredentials; refreshed: boolean }> {
    if (options.signal?.aborted) {
      const reason = options.signal.reason;
      throw reason instanceof Error ? reason : createAbortError('OAuth request aborted by caller.');
    }
    throw new UnsupportedManagedOAuthError(providerId, 'refresh');
  }

  async refresh(
    providerId: ManagedOAuthProviderId,
    _credentials: ManagedOAuthCredentials,
    options: {
      fetchImpl?: typeof fetch | FxFetch;
      signal?: AbortSignal;
      timeoutMs?: number;
    } = {},
  ): Promise<ManagedOAuthCredentials> {
    if (options.signal?.aborted) {
      const reason = options.signal.reason;
      throw reason instanceof Error ? reason : createAbortError('OAuth refresh aborted by caller.');
    }
    throw new UnsupportedManagedOAuthError(providerId, 'refresh');
  }
}

export type PendingManagedOAuthFlow =
  | {
      flowId: string;
      providerId: ManagedOAuthProviderId;
      mode: 'pkce';
      url: string;
      redirectUri?: string;
      createdAt: number;
    }
  | {
      flowId: string;
      providerId: ManagedOAuthProviderId;
      mode: 'device';
      verificationUrl: string;
      userCode: string;
      intervalMs: number;
      expiresAt: number;
      createdAt: number;
    };

export type StartManagedOAuthResult =
  | {
      ok: true;
      flowId: string;
      providerId: ManagedOAuthProviderId;
      mode: 'pkce';
      url: string;
      redirectUri?: string;
    }
  | {
      ok: true;
      flowId: string;
      providerId: ManagedOAuthProviderId;
      mode: 'device';
      verificationUrl: string;
      userCode: string;
      intervalMs: number;
      expiresAt: number;
    };

export type CompleteManagedOAuthResult =
  | {
      ok: true;
      status: 'authorized';
      providerId: ManagedOAuthProviderId;
      accountId: string | null;
      credentials: ManagedOAuthCredentials;
    }
  | {
      ok: true;
      status: 'pending';
      providerId: ManagedOAuthProviderId;
      accountId: null;
    };

export interface ManagedOAuthCredentialSink {
  saveOAuthCredentials?: (
    providerId: ManagedOAuthProviderId,
    credentials: ManagedOAuthCredentials,
    options?: { source?: ManagedOAuthWriteSource },
  ) => void | Promise<void>;
  clearOAuthCredentials?: (providerId: ManagedOAuthProviderId) => void | Promise<void>;
}

export interface ManagedOAuthManagerOptions {
  sink?: ManagedOAuthCredentialSink;
  fetchImpl?: typeof fetch | FxFetch;
  flowTtlMs?: number;
  timeoutMs?: number;
  coordinator?: ManagedOAuthRefreshCoordinator;
}

/**
 * Session manager facade for managed provider OAuth.
 *
 * Unofficial third-party ChatGPT (`libfx/chatgpt`) and Grok (`libfx/grok`) OAuth flows
 * are permanently disabled and reject with `UnsupportedManagedOAuthError`; `disconnect()`
 * remains available so legacy stored tokens can always be cleared cleanly.
 */
export class ManagedOAuthSessionManager {
  private readonly sink?: ManagedOAuthCredentialSink;
  private readonly coordinator: ManagedOAuthRefreshCoordinator;

  constructor(options: ManagedOAuthManagerOptions = {}) {
    this.sink = options.sink;
    this.coordinator =
      options.coordinator ??
      new ManagedOAuthRefreshCoordinator({
        ...(options.fetchImpl ? { fetchImpl: options.fetchImpl } : {}),
        ...(options.timeoutMs !== undefined ? { timeoutMs: options.timeoutMs } : {}),
      });
  }

  getPendingFlow(_flowId: string): PendingManagedOAuthFlow | null {
    return null;
  }

  async start(
    providerId: ManagedOAuthProviderId,
    options: { mode?: ManagedOAuthFlowMode; signal?: AbortSignal } = {},
  ): Promise<StartManagedOAuthResult> {
    if (options.signal?.aborted) {
      const reason = options.signal.reason;
      throw reason instanceof Error ? reason : createAbortError('OAuth request aborted by caller.');
    }
    throw new UnsupportedManagedOAuthError(providerId, 'start');
  }

  async complete(
    _flowId: string,
    options: { callbackAddress?: string; signal?: AbortSignal } = {},
  ): Promise<CompleteManagedOAuthResult> {
    if (options.signal?.aborted) {
      const reason = options.signal.reason;
      throw reason instanceof Error ? reason : createAbortError('OAuth request aborted by caller.');
    }
    throw new UnsupportedManagedOAuthError('unknown', 'complete');
  }

  async refresh(
    providerId: ManagedOAuthProviderId,
    credentials: ManagedOAuthCredentials,
    options: { signal?: AbortSignal; timeoutMs?: number } = {},
  ): Promise<ManagedOAuthCredentials> {
    return await this.coordinator.refresh(providerId, credentials, options);
  }

  async disconnect(providerId: ManagedOAuthProviderId): Promise<void> {
    this.coordinator.clearCredentials(providerId);
    await this.sink?.clearOAuthCredentials?.(providerId);
  }
}
