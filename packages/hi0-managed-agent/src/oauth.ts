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

export type ManagedOAuthProviderId = 'codex' | 'grok';
export type ManagedOAuthFlowMode = 'pkce' | 'device';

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
  ) => void | Promise<void>;
  clearOAuthCredentials?: (providerId: ManagedOAuthProviderId) => void | Promise<void>;
}

export interface ManagedOAuthManagerOptions {
  sink?: ManagedOAuthCredentialSink;
  fetchImpl?: typeof fetch | FxFetch;
  flowTtlMs?: number;
}

const DEFAULT_FLOW_TTL_MS = 15 * 60_000;

export class ManagedOAuthSessionManager {
  private readonly sink?: ManagedOAuthCredentialSink;
  private readonly fetchFn?: FxFetch;
  private readonly flowTtlMs: number;
  private readonly flows = new Map<string, PendingManagedOAuthFlow>();

  constructor(options: ManagedOAuthManagerOptions = {}) {
    this.sink = options.sink;
    this.fetchFn = options.fetchImpl
      ? (input, init) => (options.fetchImpl as FxFetch)(input, init)
      : undefined;
    this.flowTtlMs = Math.max(60_000, options.flowTtlMs ?? DEFAULT_FLOW_TTL_MS);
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

  private reqOpts(signal?: AbortSignal): { fetch?: FxFetch; signal?: AbortSignal } {
    return {
      ...(this.fetchFn ? { fetch: this.fetchFn } : {}),
      ...(signal ? { signal } : {}),
    };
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
        const device = await startChatgptDeviceSignIn(this.reqOpts(options.signal));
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
        const device = await startGrokDeviceSignIn(this.reqOpts(options.signal));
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
      const creds =
        flow.providerId === 'codex'
          ? await finishChatgptSignIn(flow.signIn, address, this.reqOpts(options.signal))
          : await finishGrokSignIn(flow.signIn, address, this.reqOpts(options.signal));

      await this.sink?.saveOAuthCredentials?.(flow.providerId, creds);
      this.flows.delete(flowId);
      return {
        ok: true,
        status: 'authorized',
        providerId: flow.providerId,
        accountId: creds.accountId ?? null,
        credentials: creds,
      };
    }

    const creds =
      flow.providerId === 'codex'
        ? await pollChatgptDeviceSignIn(flow.device, this.reqOpts(options.signal))
        : await pollGrokDeviceSignIn(flow.device, this.reqOpts(options.signal));

    if (!creds) {
      return {
        ok: true,
        status: 'pending',
        providerId: flow.providerId,
        accountId: null,
      };
    }

    await this.sink?.saveOAuthCredentials?.(flow.providerId, creds);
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
    options: { signal?: AbortSignal } = {},
  ): Promise<ManagedOAuthCredentials> {
    const refreshed =
      providerId === 'codex'
        ? await refreshChatgptCredentials(credentials, this.reqOpts(options.signal))
        : await refreshGrokCredentials(credentials, this.reqOpts(options.signal));
    await this.sink?.saveOAuthCredentials?.(providerId, refreshed);
    return refreshed;
  }

  async disconnect(providerId: ManagedOAuthProviderId): Promise<void> {
    for (const [id, flow] of this.flows.entries()) {
      if (flow.providerId === providerId) {
        this.flows.delete(id);
      }
    }
    await this.sink?.clearOAuthCredentials?.(providerId);
  }
}
