import { randomUUID } from 'node:crypto';
import type { FxFetch } from 'libfx';
import {
  finishSignIn as finishChatgptSignIn,
  pollDeviceSignIn as pollChatgptDeviceSignIn,
  refreshCredentials as refreshChatgptCredentials,
  startDeviceSignIn as startChatgptDeviceSignIn,
  startSignIn as startChatgptSignIn,
  type ChatgptDeviceSignIn,
  type ChatgptSignIn,
} from 'libfx/chatgpt';
import {
  finishSignIn as finishGrokSignIn,
  pollDeviceSignIn as pollGrokDeviceSignIn,
  refreshCredentials as refreshGrokCredentials,
  startDeviceSignIn as startGrokDeviceSignIn,
  startSignIn as startGrokSignIn,
  type GrokDeviceSignIn,
  type GrokSignIn,
} from 'libfx/grok';
import type { ManagedOAuthCredentials } from './types.js';
import { createAbortError } from './runtime-utils.js';
import { redactSecretText } from './secret-redaction.js';

export type ManagedOAuthProviderId = 'codex' | 'grok';
export type ManagedOAuthFlowMode = 'pkce' | 'device';
type ManagedOAuthWriteSource = 'sign_in' | 'refresh';

const DEFAULT_OAUTH_TIMEOUT_MS = 12_000;
const DEFAULT_OAUTH_REFRESH_WINDOW_MS = 5 * 60_000;

function awaitWithCallerSignal<T>(promise: Promise<T>, signal?: AbortSignal): Promise<T> {
  if (!signal) {
    return promise;
  }
  if (signal.aborted) {
    const reason = signal.reason;
    return Promise.reject(
      reason instanceof Error ? reason : createAbortError('OAuth request aborted by caller.'),
    );
  }
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => {
      const reason = signal.reason;
      reject(
        reason instanceof Error ? reason : createAbortError('OAuth request aborted by caller.'),
      );
    };
    signal.addEventListener('abort', onAbort, { once: true });
    promise.then(
      (value) => {
        signal.removeEventListener('abort', onAbort);
        resolve(value);
      },
      (err) => {
        signal.removeEventListener('abort', onAbort);
        reject(err);
      },
    );
  });
}

function sanitizeOAuthError(
  err: unknown,
  credentials?: ManagedOAuthCredentials | null,
): Error {
  const rawMessage = err instanceof Error ? err.message : String(err);
  let safe = redactSecretText(rawMessage);
  if (credentials?.accessToken) {
    safe = safe.split(credentials.accessToken).join('[REDACTED]');
  }
  if (credentials?.refreshToken) {
    safe = safe.split(credentials.refreshToken).join('[REDACTED]');
  }
  if (err instanceof Error && safe === err.message) {
    return err;
  }
  const wrapped = new Error(safe);
  if (err instanceof Error) {
    wrapped.name = err.name;
    const errWithCode = err as Error & { code?: unknown; status?: unknown };
    const wrappedWithCode = wrapped as Error & { code?: unknown; status?: unknown };
    if (errWithCode.code !== undefined) wrappedWithCode.code = errWithCode.code;
    if (errWithCode.status !== undefined) wrappedWithCode.status = errWithCode.status;
  }
  return wrapped;
}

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

interface InflightOAuthRefreshEntry {
  promise: Promise<ManagedOAuthCredentials>;
  generation: number;
  controller: AbortController;
}

/**
 * Shared per-provider single-flight OAuth refresh coordinator.
 *
 * Ensures concurrent callers (`ManagedOAuthSessionManager`, `probeProviderConnection`,
 * `ManagedFxDriver`, and `ManagedDuplexSidecar`) share at most one in-flight token
 * refresh per provider, enforce bounded `AbortController` timeouts, isolate individual
 * caller aborts, and propagate refreshed or newly signed-in credentials to subscribers.
 */
export class ManagedOAuthRefreshCoordinator {
  private readonly fetchFn?: FxFetch;
  private readonly timeoutMs: number;
  private readonly refreshWindowMs: number;
  private readonly cacheCredentials: boolean;
  private readonly loadCredentials?: ManagedOAuthRefreshCoordinatorOptions['loadCredentials'];
  private readonly onCredentialsRefreshed?: ManagedOAuthRefreshCoordinatorOptions['onCredentialsRefreshed'];
  private readonly inflight = new Map<ManagedOAuthProviderId, InflightOAuthRefreshEntry>();
  private readonly cached = new Map<ManagedOAuthProviderId, ManagedOAuthCredentials>();
  private readonly clearedProviders = new Set<ManagedOAuthProviderId>();
  private readonly generations = new Map<ManagedOAuthProviderId, number>();
  private readonly listeners = new Set<
    (providerId: ManagedOAuthProviderId, credentials: ManagedOAuthCredentials | null) => void
  >();

  constructor(options: ManagedOAuthRefreshCoordinatorOptions = {}) {
    this.fetchFn = options.fetchImpl
      ? (input, init) => (options.fetchImpl as FxFetch)(input, init)
      : undefined;
    this.timeoutMs = Math.max(1, options.timeoutMs ?? DEFAULT_OAUTH_TIMEOUT_MS);
    this.refreshWindowMs = Math.max(0, options.refreshWindowMs ?? DEFAULT_OAUTH_REFRESH_WINDOW_MS);
    this.cacheCredentials = options.cacheCredentials !== false;
    this.loadCredentials = options.loadCredentials;
    this.onCredentialsRefreshed = options.onCredentialsRefreshed;
  }

  private getGeneration(providerId: ManagedOAuthProviderId): number {
    return this.generations.get(providerId) ?? 0;
  }

  private bumpGeneration(providerId: ManagedOAuthProviderId): number {
    const next = this.getGeneration(providerId) + 1;
    this.generations.set(providerId, next);
    return next;
  }

  private notify(
    providerId: ManagedOAuthProviderId,
    credentials: ManagedOAuthCredentials | null,
  ): void {
    for (const listener of this.listeners) {
      try {
        listener(providerId, credentials);
      } catch {
        // Isolate subscriber errors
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
      this.bumpGeneration(providerId);
      this.inflight.delete(providerId);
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
    this.bumpGeneration(providerId);
    this.inflight.delete(providerId);
    this.cached.delete(providerId);
    this.notify(providerId, null);
  }

  resetAll(): void {
    const providers = new Set<ManagedOAuthProviderId>([
      'codex',
      'grok',
      ...this.cached.keys(),
      ...this.inflight.keys(),
      ...this.generations.keys(),
      ...this.clearedProviders,
    ]);
    this.clearedProviders.clear();
    for (const providerId of providers) {
      this.bumpGeneration(providerId);
      const inflight = this.inflight.get(providerId);
      if (inflight) {
        this.inflight.delete(providerId);
        inflight.controller.abort(createAbortError('OAuth refresh cancelled by reset.'));
      }
      this.cached.delete(providerId);
      this.notify(providerId, null);
    }
  }

  async resolveCredentials(
    providerId: ManagedOAuthProviderId,
    fallbackCredentials?: ManagedOAuthCredentials | null,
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

    const cached = this.getCredentials(providerId);
    const loaded = this.loadCredentials ? ((await this.loadCredentials(providerId)) ?? null) : null;
    const candidate = this.loadCredentials
      ? pickPreferredCredentials(cached, loaded)
      : pickPreferredCredentials(cached, fallbackCredentials ?? null);

    if (!candidate?.accessToken) {
      throw new Error(`Missing OAuth credentials for provider "${providerId}".`);
    }

    const shouldRefresh = options.forceRefresh === true || this.needsRefresh(candidate);
    if (!shouldRefresh) {
      return { credentials: candidate, refreshed: false };
    }

    const refreshed = await this.refresh(providerId, candidate, {
      fetchImpl: options.fetchImpl,
      signal: options.signal,
      timeoutMs: options.timeoutMs,
    });
    return { credentials: refreshed, refreshed: true };
  }

  async refresh(
    providerId: ManagedOAuthProviderId,
    credentials: ManagedOAuthCredentials,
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

    const existing = this.inflight.get(providerId);
    if (existing) {
      return awaitWithCallerSignal(existing.promise, options.signal);
    }

    const startGen = this.getGeneration(providerId);
    const effectiveTimeoutMs = Math.max(1, options.timeoutMs ?? this.timeoutMs);
    const fetchFn: FxFetch | undefined = options.fetchImpl
      ? (input, init) => (options.fetchImpl as FxFetch)(input, init)
      : this.fetchFn;

    const controller = new AbortController();
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      controller.abort(
        new Error(`OAuth token refresh for "${providerId}" timed out after ${effectiveTimeoutMs}ms.`),
      );
    }, effectiveTimeoutMs);

    let entry!: InflightOAuthRefreshEntry;
    const promise = (async () => {
      try {
        const reqOpts: { fetch?: FxFetch; signal: AbortSignal } = {
          ...(fetchFn ? { fetch: fetchFn } : {}),
          signal: controller.signal,
        };
        const refreshed =
          providerId === 'codex'
            ? await refreshChatgptCredentials(credentials, reqOpts)
            : await refreshGrokCredentials(credentials, reqOpts);

        if (this.getGeneration(providerId) === startGen) {
          const existingCached = this.cacheCredentials ? this.cached.get(providerId) : undefined;
          const accepted = !existingCached || isNewerOrEqualCredentials(refreshed, existingCached);
          if (accepted) {
            if (this.cacheCredentials) {
              this.cached.set(providerId, refreshed);
            }
            await this.onCredentialsRefreshed?.(providerId, refreshed);
            this.notify(providerId, refreshed);
          }
        }
        return refreshed;
      } catch (err) {
        if (timedOut) {
          throw new Error(
            `OAuth token refresh for "${providerId}" timed out after ${effectiveTimeoutMs}ms.`,
          );
        }
        throw sanitizeOAuthError(err, credentials);
      } finally {
        clearTimeout(timer);
        if (this.inflight.get(providerId) === entry) {
          this.inflight.delete(providerId);
        }
      }
    })();

    // Prevent unhandled rejection if the initiating caller aborts before the shared refresh fails.
    promise.catch(() => {});

    entry = { promise, generation: startGen, controller };
    this.inflight.set(providerId, entry);
    return awaitWithCallerSignal(promise, options.signal);
  }
}

export type PendingManagedOAuthFlow =
  | {
      flowId: string;
      providerId: 'codex';
      mode: 'pkce';
      url: string;
      signIn: ChatgptSignIn;
      createdAt: number;
    }
  | {
      flowId: string;
      providerId: 'codex';
      mode: 'device';
      verificationUrl: string;
      userCode: string;
      intervalMs: number;
      expiresAt: number;
      device: ChatgptDeviceSignIn;
      createdAt: number;
    }
  | {
      flowId: string;
      providerId: 'grok';
      mode: 'pkce';
      url: string;
      redirectUri: string;
      signIn: GrokSignIn;
      createdAt: number;
    }
  | {
      flowId: string;
      providerId: 'grok';
      mode: 'device';
      verificationUrl: string;
      userCode: string;
      intervalMs: number;
      expiresAt: number;
      device: GrokDeviceSignIn;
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

const DEFAULT_FLOW_TTL_MS = 15 * 60_000;

export class ManagedOAuthSessionManager {
  private readonly sink?: ManagedOAuthCredentialSink;
  private readonly fetchFn?: FxFetch;
  private readonly flowTtlMs: number;
  private readonly timeoutMs: number;
  private readonly coordinator: ManagedOAuthRefreshCoordinator;
  private readonly flows = new Map<string, PendingManagedOAuthFlow>();

  constructor(options: ManagedOAuthManagerOptions = {}) {
    this.sink = options.sink;
    this.fetchFn = options.fetchImpl
      ? (input, init) => (options.fetchImpl as FxFetch)(input, init)
      : undefined;
    this.flowTtlMs = Math.max(60_000, options.flowTtlMs ?? DEFAULT_FLOW_TTL_MS);
    this.timeoutMs = Math.max(1, options.timeoutMs ?? DEFAULT_OAUTH_TIMEOUT_MS);
    this.coordinator =
      options.coordinator ??
      new ManagedOAuthRefreshCoordinator({
        ...(this.fetchFn ? { fetchImpl: this.fetchFn } : {}),
        timeoutMs: this.timeoutMs,
      });
  }

  private pruneExpired(now = Date.now()): void {
    const cutoff = now - this.flowTtlMs;
    for (const [id, flow] of this.flows.entries()) {
      const expiredByDevice = flow.mode === 'device' && flow.expiresAt <= now;
      if (flow.createdAt < cutoff || expiredByDevice) {
        this.flows.delete(id);
      }
    }
  }

  private async withReqOpts<T>(
    signal: AbortSignal | undefined,
    fn: (opts: { fetch?: FxFetch; signal: AbortSignal }) => Promise<T>,
    timeoutMs = this.timeoutMs,
  ): Promise<T> {
    const effectiveTimeoutMs = Math.max(1, timeoutMs);
    const controller = new AbortController();
    let timedOut = false;
    const onParentAbort = () => {
      controller.abort(signal?.reason);
    };
    if (signal) {
      if (signal.aborted) {
        controller.abort(signal.reason);
      } else {
        signal.addEventListener('abort', onParentAbort, { once: true });
      }
    }
    const timer = setTimeout(() => {
      timedOut = true;
      controller.abort(new Error(`OAuth request timed out after ${effectiveTimeoutMs}ms.`));
    }, effectiveTimeoutMs);

    try {
      return await fn({
        ...(this.fetchFn ? { fetch: this.fetchFn } : {}),
        signal: controller.signal,
      });
    } catch (err) {
      if (timedOut) {
        throw new Error(`OAuth request timed out after ${effectiveTimeoutMs}ms.`);
      }
      throw sanitizeOAuthError(err);
    } finally {
      clearTimeout(timer);
      if (signal) {
        signal.removeEventListener('abort', onParentAbort);
      }
    }
  }

  getPendingFlow(flowId: string): PendingManagedOAuthFlow | null {
    this.pruneExpired();
    return this.flows.get(flowId) ?? null;
  }

  async start(
    providerId: ManagedOAuthProviderId,
    options: { mode?: ManagedOAuthFlowMode; signal?: AbortSignal } = {},
  ): Promise<StartManagedOAuthResult> {
    this.pruneExpired();
    const flowId = `oauth_${randomUUID()}`;
    const createdAt = Date.now();

    if (providerId === 'codex') {
      if (options.mode === 'device') {
        const device = await this.withReqOpts(options.signal, (opts) =>
          startChatgptDeviceSignIn(opts),
        );
        this.flows.set(flowId, {
          flowId,
          providerId: 'codex',
          mode: 'device',
          verificationUrl: device.verificationUrl,
          userCode: device.userCode,
          intervalMs: device.intervalMs,
          expiresAt: device.expiresAt,
          device,
          createdAt,
        });
        return {
          ok: true,
          flowId,
          providerId: 'codex',
          mode: 'device',
          verificationUrl: device.verificationUrl,
          userCode: device.userCode,
          intervalMs: device.intervalMs,
          expiresAt: device.expiresAt,
        };
      }

      const signIn = await startChatgptSignIn();
      this.flows.set(flowId, {
        flowId,
        providerId: 'codex',
        mode: 'pkce',
        url: signIn.url,
        signIn,
        createdAt,
      });
      return {
        ok: true,
        flowId,
        providerId: 'codex',
        mode: 'pkce',
        url: signIn.url,
      };
    }

    // Grok: default to device sign-in with automatic PKCE fallback unless caller explicitly chose 'pkce'.
    if (options.mode !== 'pkce') {
      try {
        const device = await this.withReqOpts(options.signal, (opts) =>
          startGrokDeviceSignIn(opts),
        );
        this.flows.set(flowId, {
          flowId,
          providerId: 'grok',
          mode: 'device',
          verificationUrl: device.verificationUrl,
          userCode: device.userCode,
          intervalMs: device.intervalMs,
          expiresAt: device.expiresAt,
          device,
          createdAt,
        });
        return {
          ok: true,
          flowId,
          providerId: 'grok',
          mode: 'device',
          verificationUrl: device.verificationUrl,
          userCode: device.userCode,
          intervalMs: device.intervalMs,
          expiresAt: device.expiresAt,
        };
      } catch (err) {
        if (options.mode === 'device') {
          throw err;
        }
        // Fallback to Grok PKCE sign-in if device code issuance is unavailable.
      }
    }

    const signIn = await startGrokSignIn();
    this.flows.set(flowId, {
      flowId,
      providerId: 'grok',
      mode: 'pkce',
      url: signIn.url,
      redirectUri: signIn.redirectUri,
      signIn,
      createdAt,
    });
    return {
      ok: true,
      flowId,
      providerId: 'grok',
      mode: 'pkce',
      url: signIn.url,
      redirectUri: signIn.redirectUri,
    };
  }

  /**
   * Unified completion entry point for both PKCE callback completion and Device Code polling:
   * - For `'pkce'` flows, requires `callbackAddress` (the localhost redirect URL pasted by the user).
   * - For `'device'` flows, polls once and returns `{ status: 'pending' }` or `{ status: 'authorized', credentials }`.
   */
  async complete(
    flowId: string,
    options: { callbackAddress?: string; signal?: AbortSignal } = {},
  ): Promise<CompleteManagedOAuthResult> {
    this.pruneExpired();
    const flow = this.flows.get(flowId);
    if (!flow) {
      throw new Error('OAuth sign-in session expired or was not found. Start sign-in again.');
    }

    if (flow.mode === 'pkce') {
      const address = (options.callbackAddress ?? '').trim();
      if (!address) {
        throw new Error('Callback URL or query string is required to finish PKCE sign-in.');
      }
      const creds = await this.withReqOpts(options.signal, (opts) =>
        flow.providerId === 'codex'
          ? finishChatgptSignIn(flow.signIn, address, opts)
          : finishGrokSignIn(flow.signIn, address, opts),
      );

      await this.sink?.saveOAuthCredentials?.(flow.providerId, creds, { source: 'sign_in' });
      this.coordinator.setCredentials(flow.providerId, creds, { source: 'sign_in' });
      this.flows.delete(flowId);
      return {
        ok: true,
        status: 'authorized',
        providerId: flow.providerId,
        accountId: creds.accountId ?? null,
        credentials: creds,
      };
    }

    const creds = await this.withReqOpts(options.signal, (opts) =>
      flow.providerId === 'codex'
        ? pollChatgptDeviceSignIn(flow.device, opts)
        : pollGrokDeviceSignIn(flow.device, opts),
    );

    if (!creds) {
      return {
        ok: true,
        status: 'pending',
        providerId: flow.providerId,
        accountId: null,
      };
    }

    await this.sink?.saveOAuthCredentials?.(flow.providerId, creds, { source: 'sign_in' });
    this.coordinator.setCredentials(flow.providerId, creds, { source: 'sign_in' });
    this.flows.delete(flowId);
    return {
      ok: true,
      status: 'authorized',
      providerId: flow.providerId,
      accountId: creds.accountId ?? null,
      credentials: creds,
    };
  }

  async refresh(
    providerId: ManagedOAuthProviderId,
    credentials: ManagedOAuthCredentials,
    options: { signal?: AbortSignal; timeoutMs?: number } = {},
  ): Promise<ManagedOAuthCredentials> {
    const refreshed = await this.coordinator.refresh(providerId, credentials, {
      ...(this.fetchFn ? { fetchImpl: this.fetchFn } : {}),
      signal: options.signal,
      timeoutMs: options.timeoutMs ?? this.timeoutMs,
    });
    await this.sink?.saveOAuthCredentials?.(providerId, refreshed, { source: 'refresh' });
    return refreshed;
  }

  async disconnect(providerId: ManagedOAuthProviderId): Promise<void> {
    for (const [id, flow] of this.flows.entries()) {
      if (flow.providerId === providerId) {
        this.flows.delete(id);
      }
    }
    this.coordinator.clearCredentials(providerId);
    await this.sink?.clearOAuthCredentials?.(providerId);
  }
}
