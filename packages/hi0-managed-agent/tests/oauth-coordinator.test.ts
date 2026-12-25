import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import type { FxAgent, FxNodeAgentOptions, FxProviderCredentials } from 'libfx/node';
import { ManagedDuplexSidecar } from '../src/duplex-sidecar.js';
import { ManagedFxDriver } from '../src/fx-driver.js';
import { ManagedOAuthRefreshCoordinator, ManagedOAuthSessionManager } from '../src/oauth.js';
import { probeProviderConnection } from '../src/providers.js';
import type { ManagedOAuthCredentials, ManagedResolvedProviderConfig } from '../src/types.js';

function makeUnsignedJwt(payload: Record<string, unknown>): string {
  const header = Buffer.from(JSON.stringify({ alg: 'none', typ: 'JWT' })).toString('base64url');
  const body = Buffer.from(JSON.stringify(payload)).toString('base64url');
  return `${header}.${body}.sig`;
}

function createFakeFxAgent(
  opts: FxNodeAgentOptions,
  onLoadCreds: (creds: FxProviderCredentials) => void,
): FxAgent {
  const credsFn =
    opts.provider === 'codex' || opts.provider === 'grok'
      ? (opts.credentials as () => Promise<FxProviderCredentials>)
      : null;

  const makeTurn = () => {
    const resultPromise = (async () => {
      if (credsFn) {
        const loaded = await credsFn();
        onLoadCreds(loaded);
      }
      return {
        text: 'ok',
        stopReason: 'end_turn',
        usage: {},
      };
    })();

    return {
      async *[Symbol.asyncIterator]() {
        const res = await resultPromise;
        yield { type: 'text_delta', delta: res.text };
      },
      result: resultPromise,
    };
  };

  return {
    newSessionId: async () => 'wrun_test_oauth_001',
    session: (sessionId: string) => ({
      id: sessionId,
      prompt: () => makeTurn(),
      steer: () => makeTurn(),
      cancel: async () => {},
      close: async () => {},
    }),
    close: async () => {},
  } as unknown as FxAgent;
}

describe('ManagedOAuthRefreshCoordinator', () => {
  it('coalesces simultaneous refreshes across OAuthManager, probeProviderConnection, ManagedFxDriver, and ManagedDuplexSidecar into one upstream request', async () => {
    const now = Date.now();
    const expiringJwt = makeUnsignedJwt({
      'https://api.openai.com/auth': { chatgpt_account_id: 'acct_shared_1' },
      exp: Math.floor((now + 30_000) / 1000),
    });
    const refreshedJwt = makeUnsignedJwt({
      'https://api.openai.com/auth': { chatgpt_account_id: 'acct_shared_1' },
      exp: Math.floor((now + 3_600_000) / 1000),
    });

    const initialCreds: ManagedOAuthCredentials = {
      accessToken: expiringJwt,
      refreshToken: 'rt_rotating_initial_secret',
      accountId: 'acct_shared_1',
      expiresAt: now + 30_000,
    };

    let storedCreds: ManagedOAuthCredentials = { ...initialCreds };
    let upstreamRefreshCalls = 0;
    let releaseRefresh!: () => void;
    const refreshGate = new Promise<void>((resolve) => {
      releaseRefresh = resolve;
    });
    let refreshStarted!: () => void;
    const refreshStartedPromise = new Promise<void>((resolve) => {
      refreshStarted = resolve;
    });

    const mockFetch = async (input: string | URL | Request): Promise<Response> => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
      if (url.endsWith('/oauth/token')) {
        upstreamRefreshCalls += 1;
        refreshStarted();
        await refreshGate;
        return new Response(
          JSON.stringify({
            access_token: refreshedJwt,
            refresh_token: 'rt_rotating_next_secret',
            expires_in: 3600,
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }
      return new Response('not found', { status: 404 });
    };

    const coordinator = new ManagedOAuthRefreshCoordinator({
      fetchImpl: mockFetch,
      loadCredentials: () => storedCreds,
      onCredentialsRefreshed: (_providerId, creds) => {
        storedCreds = creds;
      },
    });

    const oauthManager = new ManagedOAuthSessionManager({
      fetchImpl: mockFetch,
      coordinator,
      sink: {
        saveOAuthCredentials: (_providerId, creds) => {
          storedCreds = creds;
        },
      },
    });

    const driverLoadedCreds: FxProviderCredentials[] = [];
    const sidecarLoadedCreds: FxProviderCredentials[] = [];

    const makeStaleConfig = (): ManagedResolvedProviderConfig => ({
      providerId: 'codex',
      model: 'gpt-5.3-codex',
      baseUrl: '',
      effortMode: 'auto_fast',
      oauth: initialCreds,
    });

    const driver = new ManagedFxDriver({
      resolveProviderConfig: makeStaleConfig,
      oauthCoordinator: coordinator,
      fetchImpl: mockFetch,
      createAgent: (opts) => createFakeFxAgent(opts, (c) => driverLoadedCreds.push(c)),
    });

    const sidecar = new ManagedDuplexSidecar({
      resolveProviderConfig: makeStaleConfig,
      buildSnapshot: (sessionId) => ({
        sessionId,
        isRunning: true,
        recentMessages: [],
      }),
      oauthCoordinator: coordinator,
      fetchImpl: mockFetch,
      createAgent: (opts) => createFakeFxAgent(opts, (c) => sidecarLoadedCreds.push(c)),
    });

    try {
      // Launch all four refresh paths concurrently
      const managerRefreshPromise = oauthManager.refresh('codex', initialCreds);
      const probePromise = probeProviderConnection({
        providerId: 'codex',
        oauthCredentials: initialCreds,
        oauthCoordinator: coordinator,
        fetchImpl: mockFetch,
      });
      const driverTurn = await driver.submitInput('sess_oauth_conc_1', 'hello worker');
      const sidecarAskPromise = sidecar.askWhileRunning({
        sessionId: 'sess_oauth_conc_1',
        question: 'status?',
      });

      // Wait until the single upstream refresh request is in flight, then release it
      await refreshStartedPromise;
      await new Promise((r) => setTimeout(r, 20));
      assert.equal(upstreamRefreshCalls, 1, 'Expected exactly one upstream token refresh in flight');

      releaseRefresh();

      const [managerRes, probeRes, driverRes, sidecarRes] = await Promise.all([
        managerRefreshPromise,
        probePromise,
        driverTurn.completion,
        sidecarAskPromise,
      ]);

      assert.equal(upstreamRefreshCalls, 1, 'Expected exactly one upstream token refresh total');
      assert.equal(managerRes.refreshToken, 'rt_rotating_next_secret');
      assert.equal(probeRes.ok, true);
      assert.equal(probeRes.refreshedCredentials?.refreshToken, 'rt_rotating_next_secret');
      assert.equal(driverRes.stopReason, 'end_turn');
      assert.equal(sidecarRes.ok, true);

      assert.equal(driverLoadedCreds.length, 1);
      assert.equal(driverLoadedCreds[0]?.accessToken, refreshedJwt);
      assert.equal(driverLoadedCreds[0]?.refreshToken, 'rt_rotating_next_secret');

      assert.equal(sidecarLoadedCreds.length, 1);
      assert.equal(sidecarLoadedCreds[0]?.accessToken, refreshedJwt);
      assert.equal(sidecarLoadedCreds[0]?.refreshToken, 'rt_rotating_next_secret');

      assert.equal(storedCreds.refreshToken, 'rt_rotating_next_secret');
      assert.equal(coordinator.getCredentials('codex')?.refreshToken, 'rt_rotating_next_secret');
    } finally {
      await Promise.all([driver.close(), sidecar.close()]);
    }
  });

  it('aborts hanging OAuth refreshes after timeoutMs without leaking tokens and recovers on retry', async () => {
    const now = Date.now();
    const secretAccess = makeUnsignedJwt({
      'https://api.openai.com/auth': { chatgpt_account_id: 'acct_timeout_1' },
      exp: Math.floor((now + 10_000) / 1000),
    });
    const secretRefresh = 'rt_super_secret_timeout_token_999';
    const nextJwt = makeUnsignedJwt({
      'https://api.openai.com/auth': { chatgpt_account_id: 'acct_timeout_1' },
      exp: Math.floor((now + 3_600_000) / 1000),
    });

    const creds: ManagedOAuthCredentials = {
      accessToken: secretAccess,
      refreshToken: secretRefresh,
      accountId: 'acct_timeout_1',
      expiresAt: now + 10_000,
    };

    let shouldHang = true;
    const mockFetch = async (_input: string | URL | Request, init?: RequestInit): Promise<Response> => {
      if (shouldHang) {
        return new Promise<Response>((_resolve, reject) => {
          const onAbort = () => {
            reject(new Error(`aborted with token ${secretRefresh}`));
          };
          if (init?.signal?.aborted) {
            onAbort();
            return;
          }
          init?.signal?.addEventListener('abort', onAbort, { once: true });
        });
      }
      return new Response(
        JSON.stringify({
          access_token: nextJwt,
          refresh_token: 'rt_recovered_token',
          expires_in: 3600,
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      );
    };

    // 1. ManagedOAuthSessionManager.refresh times out cleanly
    const manager = new ManagedOAuthSessionManager({
      fetchImpl: mockFetch,
      timeoutMs: 60,
    });
    await assert.rejects(
      () => manager.refresh('codex', creds),
      (err: unknown) => {
        assert.ok(err instanceof Error);
        assert.match(err.message, /timed out/i);
        assert.equal(err.message.includes(secretRefresh), false);
        assert.equal(err.message.includes(secretAccess), false);
        return true;
      },
    );

    // 2. probeProviderConnection times out cleanly
    const probeTimeout = await probeProviderConnection({
      providerId: 'codex',
      oauthCredentials: creds,
      fetchImpl: mockFetch,
      timeoutMs: 500,
    });
    assert.equal(probeTimeout.ok, false);
    assert.equal(probeTimeout.stage, 'oauth');
    assert.match(probeTimeout.error ?? '', /timed out/i);
    assert.equal((probeTimeout.error ?? '').includes(secretRefresh), false);
    assert.equal((probeTimeout.error ?? '').includes(secretAccess), false);

    // 3. Subsequent refresh succeeds (in-flight map was cleaned up in finally)
    shouldHang = false;
    const recovered = await manager.refresh('codex', creds);
    assert.equal(recovered.refreshToken, 'rt_recovered_token');
  });

  it('isolates a single caller AbortSignal without cancelling the shared in-flight refresh', async () => {
    const now = Date.now();
    const expiringJwt = makeUnsignedJwt({
      'https://api.openai.com/auth': { chatgpt_account_id: 'acct_abort_iso' },
      exp: Math.floor((now + 10_000) / 1000),
    });
    const refreshedJwt = makeUnsignedJwt({
      'https://api.openai.com/auth': { chatgpt_account_id: 'acct_abort_iso' },
      exp: Math.floor((now + 3_600_000) / 1000),
    });

    const creds: ManagedOAuthCredentials = {
      accessToken: expiringJwt,
      refreshToken: 'rt_abort_iso_old',
      accountId: 'acct_abort_iso',
      expiresAt: now + 10_000,
    };

    let releaseFetch!: () => void;
    const fetchGate = new Promise<void>((r) => {
      releaseFetch = r;
    });
    let fetchCalls = 0;

    const coordinator = new ManagedOAuthRefreshCoordinator({
      fetchImpl: async (_input: string | URL | Request, init?: RequestInit) => {
        fetchCalls += 1;
        await fetchGate;
        assert.equal(init?.signal?.aborted, false, 'Shared upstream fetch must not be aborted by one caller');
        return new Response(
          JSON.stringify({
            access_token: refreshedJwt,
            refresh_token: 'rt_abort_iso_new',
            expires_in: 3600,
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      },
    });

    const caller1Abort = new AbortController();
    const p1 = coordinator.refresh('codex', creds, { signal: caller1Abort.signal });
    const p2 = coordinator.refresh('codex', creds);

    caller1Abort.abort(new Error('caller 1 cancelled'));
    await assert.rejects(() => p1, /caller 1 cancelled/);

    releaseFetch();
    const res2 = await p2;
    assert.equal(fetchCalls, 1);
    assert.equal(res2.refreshToken, 'rt_abort_iso_new');
  });

  it('supersedes and clears coordinator state immediately on sign-in complete and disconnect', async () => {
    const now = Date.now();
    const oldJwt = makeUnsignedJwt({
      'https://api.openai.com/auth': { chatgpt_account_id: 'acct_gen_1' },
      exp: Math.floor((now + 10_000) / 1000),
    });
    const staleRefreshJwt = makeUnsignedJwt({
      'https://api.openai.com/auth': { chatgpt_account_id: 'acct_gen_1' },
      exp: Math.floor((now + 3_600_000) / 1000),
    });
    const newSignInJwt = makeUnsignedJwt({
      'https://api.openai.com/auth': { chatgpt_account_id: 'acct_gen_2' },
      exp: Math.floor((now + 1_800_000) / 1000),
    });

    let releaseStaleRefresh!: () => void;
    const staleGate = new Promise<void>((r) => {
      releaseStaleRefresh = r;
    });
    let persistCalls = 0;

    const mockFetch = async (_input: string | URL | Request, init?: RequestInit): Promise<Response> => {
      const bodyStr = String(init?.body ?? '');
      if (bodyStr.includes('grant_type":"refresh_token') || bodyStr.includes('grant_type=refresh_token')) {
        await staleGate;
        return new Response(
          JSON.stringify({
            access_token: staleRefreshJwt,
            refresh_token: 'rt_stale_inflight',
            expires_in: 3600,
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }
      return new Response(
        JSON.stringify({
          access_token: newSignInJwt,
          refresh_token: 'rt_fresh_signin',
          expires_in: 1800,
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      );
    };

    const coordinator = new ManagedOAuthRefreshCoordinator({
      fetchImpl: mockFetch,
      onCredentialsRefreshed: () => {
        persistCalls += 1;
      },
    });
    const manager = new ManagedOAuthSessionManager({
      fetchImpl: mockFetch,
      coordinator,
    });

    // Start an in-flight refresh for old credentials
    const inflightRefresh = coordinator.refresh('codex', {
      accessToken: oldJwt,
      refreshToken: 'rt_old',
      accountId: 'acct_gen_1',
      expiresAt: now + 10_000,
    });

    // User completes a brand new PKCE sign-in while refresh is still in flight
    const started = await manager.start('codex');
    assert.equal(started.mode, 'pkce');
    const pending = manager.getPendingFlow(started.flowId);
    assert.ok(pending && pending.mode === 'pkce');
    const completed = await manager.complete(started.flowId, {
      callbackAddress: `http://localhost:1455/auth/callback?code=code_new&state=${encodeURIComponent(pending.signIn.state)}`,
    });
    assert.equal(completed.status, 'authorized');
    assert.equal(coordinator.getCredentials('codex')?.refreshToken, 'rt_fresh_signin');

    // Now the stale refresh finishes — it must NOT overwrite coordinator cache or call onCredentialsRefreshed
    releaseStaleRefresh();
    await inflightRefresh;
    assert.equal(coordinator.getCredentials('codex')?.refreshToken, 'rt_fresh_signin');
    assert.equal(persistCalls, 0);

    // Disconnect clears coordinator state immediately
    await manager.disconnect('codex');
    assert.equal(coordinator.getCredentials('codex'), null);
  });
});
