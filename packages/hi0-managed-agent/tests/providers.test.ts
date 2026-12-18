import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { after, describe, it } from 'node:test';
import { ManagedOAuthSessionManager } from '../src/oauth.js';
import {
  MANAGED_PROVIDER_PRESETS,
  getManagedProviderPreset,
  isValidManagedProviderId,
  maskApiKey,
  probeProviderConnection,
  validateProviderBaseUrl,
} from '../src/providers.js';
import type { ManagedOAuthCredentials } from '../src/types.js';

function makeUnsignedJwt(claims: Record<string, unknown>): string {
  const header = Buffer.from(JSON.stringify({ alg: 'none', typ: 'JWT' })).toString('base64url');
  const payload = Buffer.from(JSON.stringify(claims)).toString('base64url');
  return `${header}.${payload}.sig`;
}

describe('Universal BYOK providers, connection probes, and OAuth session manager', () => {
  const serversToClose: Array<() => Promise<void>> = [];

  after(async () => {
    for (const closeFn of serversToClose) {
      await closeFn();
    }
  });

  it('exposes all 11 required ManagedProviderId presets and masks secrets safely', () => {
    const ids = MANAGED_PROVIDER_PRESETS.map((p) => p.id);
    assert.deepEqual(
      [...ids].sort(),
      [
        'anthropic',
        'codex',
        'custom',
        'deepseek',
        'gateway',
        'gemini',
        'grok',
        'lmstudio',
        'ollama',
        'openai',
        'openrouter',
      ],
    );
    for (const id of ids) {
      assert.equal(isValidManagedProviderId(id), true);
      assert.equal(getManagedProviderPreset(id).id, id);
    }
    assert.equal(isValidManagedProviderId('nonexistent'), false);

    const masked = maskApiKey('test-key-prefix-1234567890abcdef');
    assert.ok(masked && !masked.includes('1234567890'));
    assert.equal(maskApiKey(''), undefined);

    assert.equal(validateProviderBaseUrl('https://api.openai.com/v1/').ok, true);
    assert.equal(validateProviderBaseUrl('http://127.0.0.1:11434/v1').ok, true);
    assert.equal(validateProviderBaseUrl('http://api.openai.com/v1').ok, false);
    assert.equal(validateProviderBaseUrl('https://user:pass@example.com/v1').ok, false);
  });

  it('probes Anthropic (/v1/models & /v1/messages fallback), Gemini (/v1beta/models), Gateway, and OpenAI-compatible (/models & /chat/completions fallback) against 127.0.0.1:0', async () => {
    let anthropicModels404 = false;
    let openAiModels404 = false;

    const server = createServer(async (req, res) => {
      const url = req.url ?? '';

      // Anthropic routes
      if (url === '/ant/v1/models') {
        if (req.headers['x-api-key'] !== 'test-ant-key' || req.headers['anthropic-version'] !== '2023-06-01') {
          res.writeHead(401, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ error: 'unauthorized' }));
          return;
        }
        if (anthropicModels404) {
          res.writeHead(404, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ error: 'models endpoint not implemented by relay' }));
          return;
        }
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(
          JSON.stringify({
            data: [{ id: 'claude-sonnet-4-5' }, { id: 'claude-haiku-4-5' }],
          }),
        );
        return;
      }

      if (url === '/ant/v1/messages' && req.method === 'POST') {
        if (req.headers['x-api-key'] !== 'test-ant-key') {
          res.writeHead(401, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ error: 'bad key' }));
          return;
        }
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ id: 'msg_1', content: [{ type: 'text', text: 'ok' }] }));
        return;
      }

      // Gemini route
      if (url === '/gemini/v1beta/models') {
        if (req.headers['x-goog-api-key'] !== 'test-gem-key') {
          res.writeHead(403, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ error: 'invalid gemini key' }));
          return;
        }
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(
          JSON.stringify({
            models: [
              {
                name: 'models/gemini-2.5-pro',
                supportedGenerationMethods: ['generateContent'],
              },
              {
                name: 'models/text-embedding-004',
                supportedGenerationMethods: ['embedContent'],
              },
            ],
          }),
        );
        return;
      }

      // OpenAI / Ollama routes
      if (url === '/oai/v1/models') {
        if (openAiModels404) {
          res.writeHead(404, { 'content-type': 'application/json' });
          res.end('{}');
          return;
        }
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ data: [{ id: 'gpt-4.1' }, { id: 'gpt-5' }] }));
        return;
      }

      if (url === '/oai/v1/chat/completions' && req.method === 'POST') {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(
          JSON.stringify({
            id: 'cmpl_1',
            choices: [{ index: 0, message: { role: 'assistant', content: 'pong' } }],
          }),
        );
        return;
      }

      res.writeHead(404);
      res.end();
    });

    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
    serversToClose.push(() => new Promise<void>((resolve) => server.close(() => resolve())));
    const port = (server.address() as AddressInfo).port;
    const origin = `http://127.0.0.1:${port}`;

    // 1. Anthropic /v1/models success + 401 check + 404 -> /v1/messages fallback
    const antOk = await probeProviderConnection({
      providerId: 'anthropic',
      baseUrl: `${origin}/ant/v1`,
      apiKey: 'test-ant-key',
    });
    assert.equal(antOk.ok, true);
    assert.deepEqual(antOk.models, ['claude-haiku-4-5', 'claude-sonnet-4-5']);

    const antBad = await probeProviderConnection({
      providerId: 'anthropic',
      baseUrl: `${origin}/ant/v1`,
      apiKey: 'wrong-key',
    });
    assert.equal(antBad.ok, false);
    assert.match(antBad.error ?? '', /401/);

    anthropicModels404 = true;
    const antFallback = await probeProviderConnection({
      providerId: 'anthropic',
      baseUrl: `${origin}/ant/v1`,
      apiKey: 'test-ant-key',
      model: 'claude-sonnet-4-5',
    });
    assert.equal(antFallback.ok, true);
    assert.equal(antFallback.models.includes('claude-sonnet-4-5'), true);

    // 2. Gemini /v1beta/models
    const gemOk = await probeProviderConnection({
      providerId: 'gemini',
      baseUrl: `${origin}/gemini/v1beta`,
      apiKey: 'test-gem-key',
    });
    assert.equal(gemOk.ok, true);
    assert.deepEqual(gemOk.models, ['gemini-2.5-pro']);

    // 3. OpenAI-compatible /models + 404 /chat/completions fallback + local Ollama without key
    const oaiOk = await probeProviderConnection({
      providerId: 'openai',
      baseUrl: `${origin}/oai/v1`,
      apiKey: 'test-oai-key',
    });
    assert.equal(oaiOk.ok, true);
    assert.deepEqual(oaiOk.models, ['gpt-4.1', 'gpt-5']);

    openAiModels404 = true;
    const ollamaFallback = await probeProviderConnection({
      providerId: 'ollama',
      baseUrl: `${origin}/oai/v1`,
      model: 'qwen2.5-coder:14b',
    });
    assert.equal(ollamaFallback.ok, true);
    assert.equal(ollamaFallback.models.includes('qwen2.5-coder:14b'), true);

    // 4. AI Gateway via injected fetch
    const gwOk = await probeProviderConnection({
      providerId: 'gateway',
      apiKey: 'test-gw-key',
      fetchImpl: async () =>
        new Response(
          JSON.stringify({
            data: [
              { id: 'anthropic/claude-sonnet-4.5', type: 'language' },
              { id: 'openai/gpt-5', type: 'language' },
            ],
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        ),
    });
    assert.equal(gwOk.ok, true);
    assert.equal(gwOk.models.includes('anthropic/claude-sonnet-4.5'), true);
  });

  it('manages ChatGPT PKCE, Grok Device sign-in, OAuth token refresh probe, and disconnect', async () => {
    const saved = new Map<string, ManagedOAuthCredentials>();
    let grokPollAttempts = 0;

    const freshChatgptJwt = makeUnsignedJwt({
      'https://api.openai.com/auth': { chatgpt_account_id: 'acct_chatgpt_42' },
      exp: Math.floor((Date.now() + 3600_000) / 1000),
    });

    const mockOAuthFetch = async (input: string, init?: RequestInit): Promise<Response> => {
      // ChatGPT PKCE & refresh
      if (input.endsWith('/oauth/token')) {
        return new Response(
          JSON.stringify({
            access_token: freshChatgptJwt,
            refresh_token: 'rt_chatgpt_rotated',
            expires_in: 3600,
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }
      // Grok device code start
      if (input.endsWith('/oauth2/device/code')) {
        return new Response(
          JSON.stringify({
            device_code: 'dev_grok_123',
            user_code: 'ABCD-1234',
            verification_uri: 'https://accounts.x.ai/device',
            expires_in: 600,
            interval: 2,
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }
      // Grok device code poll
      if (input.endsWith('/oauth2/token')) {
        const bodyStr = String(init?.body ?? '');
        if (bodyStr.includes('device_code')) {
          grokPollAttempts += 1;
          if (grokPollAttempts === 1) {
            return new Response(JSON.stringify({ error: 'authorization_pending' }), {
              status: 400,
              headers: { 'content-type': 'application/json' },
            });
          }
        }
        return new Response(
          JSON.stringify({
            access_token: 'grok_at_live',
            refresh_token: 'grok_rt_live',
            expires_in: 3600,
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }
      // Grok userinfo / account lookup
      if (input.includes('x.ai')) {
        return new Response(
          JSON.stringify({
            sub: 'acct_grok_99',
            user_id: 'acct_grok_99',
            account_id: 'acct_grok_99',
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }
      return new Response('not found', { status: 404 });
    };

    const manager = new ManagedOAuthSessionManager({
      fetchImpl: mockOAuthFetch,
      sink: {
        saveOAuthCredentials: (providerId, creds) => {
          saved.set(providerId, creds);
        },
        clearOAuthCredentials: (providerId) => {
          saved.delete(providerId);
        },
      },
    });

    // 1. Codex PKCE start + complete
    const codexStart = await manager.start('codex');
    assert.equal(codexStart.mode, 'pkce');
    const pendingCodex = manager.getPendingFlow(codexStart.flowId);
    assert.ok(pendingCodex && pendingCodex.mode === 'pkce');
    const callbackUrl = `http://localhost:1455/auth/callback?code=auth_code_123&state=${encodeURIComponent(pendingCodex.signIn.state)}`;
    const codexDone = await manager.complete(codexStart.flowId, {
      callbackAddress: callbackUrl,
    });
    assert.equal(codexDone.status, 'authorized');
    assert.equal(codexDone.accountId, 'acct_chatgpt_42');
    assert.equal(saved.get('codex')?.accountId, 'acct_chatgpt_42');

    // 2. Probe near-expiry Codex credentials -> auto refresh
    const probeRefreshed = await probeProviderConnection({
      providerId: 'codex',
      oauthCredentials: {
        accessToken: freshChatgptJwt,
        refreshToken: 'rt_chatgpt_old',
        accountId: 'acct_chatgpt_42',
        expiresAt: Date.now() + 10_000,
      },
      fetchImpl: mockOAuthFetch,
    });
    assert.equal(probeRefreshed.ok, true);
    assert.equal(probeRefreshed.refreshedCredentials?.refreshToken, 'rt_chatgpt_rotated');

    // 3. Grok Device start + pending poll + authorized poll + disconnect
    const grokStart = await manager.start('grok');
    assert.equal(grokStart.mode, 'device');
    if (grokStart.mode === 'device') {
      assert.equal(grokStart.userCode, 'ABCD-1234');
    }
    const poll1 = await manager.complete(grokStart.flowId);
    assert.equal(poll1.status, 'pending');
    const poll2 = await manager.complete(grokStart.flowId);
    assert.equal(poll2.status, 'authorized');
    assert.equal(saved.has('grok'), true);

    await manager.disconnect('grok');
    assert.equal(saved.has('grok'), false);
  });
});
