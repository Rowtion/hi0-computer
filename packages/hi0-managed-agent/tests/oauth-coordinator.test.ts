import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  ManagedOAuthRefreshCoordinator,
  ManagedOAuthSessionManager,
  UNSUPPORTED_UNOFFICIAL_OAUTH_ERROR_CODE,
  UnsupportedManagedOAuthError,
} from '../src/oauth.js';
import { probeProviderConnection } from '../src/providers.js';
import type { ManagedOAuthCredentials } from '../src/types.js';

describe('ManagedOAuthRefreshCoordinator & ManagedOAuthSessionManager (HIGH-07 boundary)', () => {
  it('rejects codex and grok OAuth start, complete, refresh, and probe flows with structured unsupported errors without issuing upstream requests', async () => {
    let fetchCalls = 0;
    const guardFetch = async (): Promise<Response> => {
      fetchCalls += 1;
      throw new Error('Unexpected upstream OAuth network call');
    };

    const coordinator = new ManagedOAuthRefreshCoordinator({ fetchImpl: guardFetch });
    const manager = new ManagedOAuthSessionManager({
      fetchImpl: guardFetch,
      coordinator,
    });

    const staleCreds: ManagedOAuthCredentials = {
      accessToken: 'legacy_access_token',
      refreshToken: 'legacy_refresh_token',
      accountId: 'acct_legacy',
      expiresAt: Date.now() + 10_000,
    };

    await assert.rejects(
      () => manager.start('codex'),
      (err: unknown) => {
        assert.ok(err instanceof UnsupportedManagedOAuthError);
        assert.equal(err.code, UNSUPPORTED_UNOFFICIAL_OAUTH_ERROR_CODE);
        assert.equal(err.statusCode, 410);
        assert.equal(err.providerId, 'codex');
        assert.equal(err.operation, 'start');
        assert.match(err.message, /codex app-server/i);
        assert.match(err.recommendedPath, /codex app-server/i);
        return true;
      },
    );

    await assert.rejects(
      () => manager.start('grok', { mode: 'device' }),
      (err: unknown) => {
        assert.ok(err instanceof UnsupportedManagedOAuthError);
        assert.equal(err.code, UNSUPPORTED_UNOFFICIAL_OAUTH_ERROR_CODE);
        assert.equal(err.statusCode, 410);
        assert.equal(err.providerId, 'grok');
        assert.equal(err.operation, 'start');
        assert.match(err.message, /official xAI API key/i);
        return true;
      },
    );

    await assert.rejects(
      () => manager.complete('oauth_fake_flow', { callbackAddress: 'http://localhost:1455/cb?code=1' }),
      (err: unknown) => {
        assert.ok(err instanceof UnsupportedManagedOAuthError);
        assert.equal(err.code, UNSUPPORTED_UNOFFICIAL_OAUTH_ERROR_CODE);
        assert.equal(err.statusCode, 410);
        assert.equal(err.operation, 'complete');
        return true;
      },
    );

    await assert.rejects(
      () => manager.refresh('codex', staleCreds),
      (err: unknown) => {
        assert.ok(err instanceof UnsupportedManagedOAuthError);
        assert.equal(err.code, UNSUPPORTED_UNOFFICIAL_OAUTH_ERROR_CODE);
        assert.equal(err.providerId, 'codex');
        assert.equal(err.operation, 'refresh');
        return true;
      },
    );

    await assert.rejects(
      () => coordinator.resolveCredentials('grok', staleCreds, { fetchImpl: guardFetch }),
      (err: unknown) => {
        assert.ok(err instanceof UnsupportedManagedOAuthError);
        assert.equal(err.code, UNSUPPORTED_UNOFFICIAL_OAUTH_ERROR_CODE);
        assert.equal(err.providerId, 'grok');
        assert.equal(err.operation, 'refresh');
        return true;
      },
    );

    const codexProbe = await probeProviderConnection({
      providerId: 'codex',
      oauthCredentials: staleCreds,
      oauthCoordinator: coordinator,
      fetchImpl: guardFetch,
    });
    assert.equal(codexProbe.ok, false);
    assert.equal(codexProbe.stage, 'oauth');
    assert.match(codexProbe.error ?? '', /codex app-server/i);

    assert.equal(manager.getPendingFlow('any'), null);
    assert.equal(fetchCalls, 0, 'Removed unofficial OAuth flows must never perform network calls');
  });

  it('respects already-aborted caller AbortSignal and allows disconnect() to wipe legacy cached credentials', async () => {
    const cleared: string[] = [];
    const notifications: Array<{ providerId: string; hasCreds: boolean }> = [];
    const coordinator = new ManagedOAuthRefreshCoordinator();
    const unsub = coordinator.subscribe((providerId, creds) => {
      notifications.push({ providerId, hasCreds: creds !== null });
    });

    const manager = new ManagedOAuthSessionManager({
      coordinator,
      sink: {
        clearOAuthCredentials: (providerId) => {
          cleared.push(providerId);
        },
      },
    });

    const legacyCreds: ManagedOAuthCredentials = {
      accessToken: 'legacy_tok',
      refreshToken: 'legacy_rt',
      expiresAt: Date.now() + 60_000,
    };
    assert.equal(coordinator.setCredentials('codex', legacyCreds, { source: 'sign_in' }), true);
    assert.equal(coordinator.getCredentials('codex')?.accessToken, 'legacy_tok');

    const abortController = new AbortController();
    abortController.abort(new Error('caller cancelled'));
    await assert.rejects(
      () => coordinator.refresh('codex', legacyCreds, { signal: abortController.signal }),
      /caller cancelled/,
    );

    await manager.disconnect('codex');
    assert.equal(coordinator.getCredentials('codex'), null);
    assert.deepEqual(cleared, ['codex']);
    assert.deepEqual(notifications, [
      { providerId: 'codex', hasCreds: true },
      { providerId: 'codex', hasCreds: false },
    ]);
    unsub();
  });
});
