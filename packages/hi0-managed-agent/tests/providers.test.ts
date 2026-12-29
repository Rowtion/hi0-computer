import assert from 'node:assert/strict';
import { createServer, type IncomingMessage } from 'node:http';
import type { AddressInfo } from 'node:net';
import { after, describe, it } from 'node:test';
import {
  inferModelCapabilities,
  parseFxCodingAgentCatalog,
  parseModelsDevCatalog,
  syncExternalModelCatalog,
} from '../src/model-catalog.js';
import { ManagedOAuthSessionManager } from '../src/oauth.js';
import {
  MANAGED_PROVIDER_PRESETS,
  fetchProviderModels,
  getManagedProviderPreset,
  inferCustomModelMetadata,
  isCustomProfileId,
  isValidManagedProviderId,
  maskApiKey,
  mintCustomProfileId,
  probeProviderConnection,
  validateProviderBaseUrl,
} from '../src/providers.js';
import type { ManagedOAuthCredentials } from '../src/types.js';

function makeUnsignedJwt(claims: Record<string, unknown>): string {
  const header = Buffer.from(JSON.stringify({ alg: 'none', typ: 'JWT' })).toString('base64url');
  const payload = Buffer.from(JSON.stringify(claims)).toString('base64url');
  return `${header}.${payload}.sig`;
}

async function readJsonBody(req: IncomingMessage): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = [];
  for await (const chunk of req) {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
  }
  const text = Buffer.concat(chunks).toString('utf8');
  return text ? (JSON.parse(text) as Record<string, unknown>) : {};
}

describe('December 2026 Frontier Catalog, Multi-Relay Providers, Live Discovery, and 2-Stage Inference Probes', () => {
  const serversToClose: Array<() => Promise<void>> = [];

  after(async () => {
    for (const closeFn of serversToClose) {
      await closeFn();
    }
  });

  it('exposes all 14 December 2026 presets, custom:<slug> profile IDs, and 1M+ frontier metadata', () => {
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
        'moonshot',
        'ollama',
        'openai',
        'openrouter',
        'qwen',
        'zai',
      ],
    );

    assert.equal(getManagedProviderPreset('anthropic').defaultModel, 'claude-sonnet-5-5');
    assert.equal(getManagedProviderPreset('openai').defaultModel, 'gpt-6.3-astra');
    assert.equal(getManagedProviderPreset('gemini').defaultModel, 'gemini-4-carbon');
    assert.equal(getManagedProviderPreset('codex').defaultModel, 'gpt-6.2-sol');
    assert.equal(getManagedProviderPreset('grok').defaultModel, 'grok-4.7');
    assert.equal(getManagedProviderPreset('gateway').defaultModel, 'anthropic/claude-sonnet-5.5');
    assert.equal(getManagedProviderPreset('openrouter').defaultModel, 'anthropic/claude-sonnet-5.5');
    assert.equal(getManagedProviderPreset('deepseek').defaultModel, 'deepseek-v4-pro');
    assert.equal(getManagedProviderPreset('zai').defaultModel, 'glm-5.4');
    assert.equal(getManagedProviderPreset('moonshot').defaultModel, 'kimi-k3.1-pro');
    assert.equal(getManagedProviderPreset('qwen').defaultModel, 'qwen4-max');
    assert.equal(getManagedProviderPreset('ollama').defaultModel, 'qwen4:35b-a3b');
    assert.equal(getManagedProviderPreset('lmstudio').defaultModel, 'local-model');

    for (const id of ids) {
      assert.equal(isValidManagedProviderId(id), true);
      assert.equal(getManagedProviderPreset(id).id, id);
    }

    const minted = mintCustomProfileId(undefined, 'Claude HK Relay', new Set(['custom:claude-hk-relay']));
    assert.equal(minted, 'custom:claude-hk-relay-2');
    assert.equal(isCustomProfileId(minted), true);
    assert.equal(isValidManagedProviderId(minted), true);
    assert.equal(getManagedProviderPreset(minted).id, minted);
    assert.equal(isValidManagedProviderId('nonexistent'), false);

    // Verify 1M+ context windows and capability flags across December 2026 frontier models
    const claude55 = inferModelCapabilities('claude-sonnet-5-5', 'anthropic');
    assert.equal(claude55.contextWindow, 1_000_000);
    assert.equal(claude55.reasoning, true);
    assert.equal(claude55.vision, true);

    const gpt63 = inferModelCapabilities('gpt-6.3-astra', 'openai');
    assert.equal(gpt63.contextWindow, 1_050_000);
    assert.equal(gpt63.reasoning, true);
    assert.equal(gpt63.vision, true);
    assert.equal(
      inferCustomModelMetadata('openai', 'gpt-6.3-astra').outputLimitField,
      'max_completion_tokens',
    );

    const gemini4 = inferModelCapabilities('gemini-4-carbon', 'gemini');
    assert.equal(gemini4.contextWindow, 1_000_000);
    assert.equal(gemini4.reasoning, true);
    assert.equal(gemini4.vision, true);

    const glm54 = inferModelCapabilities('glm-5.4', 'zai');
    assert.equal(glm54.contextWindow, 1_048_576);
    assert.equal(glm54.vision, true);

    const kimiK3 = inferModelCapabilities('kimi-k3.1-pro', 'moonshot');
    assert.equal(kimiK3.contextWindow, 1_000_000);
    assert.equal(kimiK3.reasoning, true);

    const qwen4 = inferModelCapabilities('qwen4-max', 'qwen');
    assert.equal(qwen4.contextWindow, 1_000_000);
    assert.equal(qwen4.vision, true);

    // Parse & sync external `fx` + `models.dev` catalog schemas
    const parsedFx = parseFxCodingAgentCatalog({
      data: [
        {
          id: 'anthropic/claude-fable-5.2',
          name: 'Claude Fable 5.2',
          type: 'language',
          context_window: 1_000_000,
          max_tokens: 128_000,
          tags: ['reasoning', 'vision', 'tool-use'],
        },
        {
          id: 'openai/text-embedding-3-large',
          type: 'embedding',
        },
      ],
    });
    assert.equal(parsedFx.length, 1);
    assert.equal(parsedFx[0]?.id, 'anthropic/claude-fable-5.2');
    assert.equal(parsedFx[0]?.reasoning, true);

    const parsedModelsDev = parseModelsDevCatalog({
      zai: {
        models: {
          'glm-5.4': {
            id: 'glm-5.4',
            name: 'GLM 5.4',
            reasoning: true,
            tool_call: true,
            modalities: { input: ['text', 'image'] },
            limit: { context: 1_048_576, output: 262_144 },
          },
        },
      },
    });
    assert.equal(parsedModelsDev.length, 1);
    assert.equal(parsedModelsDev[0]?.vision, true);

    const masked = maskApiKey('test-key-prefix-1234567890abcdef');
    assert.ok(masked && !masked.includes('1234567890'));
    assert.equal(maskApiKey(''), undefined);

    assert.equal(validateProviderBaseUrl('https://api.openai.com/v1/').ok, true);
    assert.equal(validateProviderBaseUrl('http://127.0.0.1:11434/v1').ok, true);
    assert.equal(validateProviderBaseUrl('http://api.openai.com/v1').ok, false);
    assert.equal(validateProviderBaseUrl('https://user:pass@example.com/v1').ok, false);
  });

  it('fetches live models and executes 2-stage inference probes across Anthropic, Anthropic-relay, Gemini, OpenRouter, Ollama /api/tags, Gateway, and OpenAI reasoning fallback against 127.0.0.1:0', async () => {
    let anthropicModels404 = false;
    let ollamaV1Models404 = false;
    const seenOpenAiBodies: Array<Record<string, unknown>> = [];

    const server = createServer(async (req, res) => {
      const url = req.url ?? '';

      // 1. Anthropic & Anthropic-protocol custom relay routes
      if (url === '/ant/v1/models') {
        const hasValidKey =
          req.headers['x-api-key'] === 'test-ant-key' ||
          req.headers.authorization === 'Bearer test-relay-key';
        if (!hasValidKey || req.headers['anthropic-version'] !== '2023-06-01') {
          res.writeHead(401, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ error: { message: 'unauthorized anthropic key' } }));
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
            data: [{ id: 'claude-sonnet-5-5' }, { id: 'claude-haiku-5-5' }],
          }),
        );
        return;
      }

      if (url === '/ant/v1/messages' && req.method === 'POST') {
        const body = await readJsonBody(req);
        const hasValidKey =
          req.headers['x-api-key'] === 'test-ant-key' ||
          (req.headers['x-api-key'] === 'test-relay-key' &&
            req.headers.authorization === 'Bearer test-relay-key');
        if (!hasValidKey) {
          res.writeHead(401, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ error: { message: 'bad key' } }));
          return;
        }
        if (body.model === 'nonexistent-claude') {
          res.writeHead(404, { 'content-type': 'application/json' });
          res.end(
            JSON.stringify({
              type: 'error',
              error: { type: 'not_found_error', message: 'model: nonexistent-claude' },
            }),
          );
          return;
        }
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ id: 'msg_1', content: [{ type: 'text', text: 'ok' }] }));
        return;
      }

      // 2. Gemini `/v1beta/models` + `:generateContent`
      if (url === '/gemini/v1beta/models' && req.method === 'GET') {
        if (req.headers['x-goog-api-key'] !== 'test-gem-key') {
          res.writeHead(403, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ error: { message: 'invalid gemini key' } }));
          return;
        }
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(
          JSON.stringify({
            models: [
              {
                name: 'models/gemini-4-carbon',
                displayName: 'Gemini 4 Carbon',
                inputTokenLimit: 1_000_000,
                outputTokenLimit: 128_000,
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

      if (
        url === '/gemini/v1beta/models/gemini-4-carbon:generateContent' &&
        req.method === 'POST'
      ) {
        if (req.headers['x-goog-api-key'] !== 'test-gem-key') {
          res.writeHead(403, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ error: { message: 'invalid gemini key' } }));
          return;
        }
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(
          JSON.stringify({
            candidates: [{ content: { parts: [{ text: 'hi' }] } }],
          }),
        );
        return;
      }

      // 3. OpenRouter keyless `/models` with rich metadata
      if (url === '/openrouter/v1/models' && req.method === 'GET') {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(
          JSON.stringify({
            data: [
              {
                id: 'anthropic/claude-sonnet-5.5',
                name: 'Anthropic: Claude Sonnet 5.5',
                context_length: 1_000_000,
                architecture: { input_modalities: ['text', 'image'] },
                supported_parameters: ['tools', 'reasoning'],
              },
            ],
          }),
        );
        return;
      }

      // 4. OpenAI / Ollama routes (including reasoning model rejecting `max_tokens`!)
      if (url === '/oai/v1/models' && req.method === 'GET') {
        if (ollamaV1Models404) {
          res.writeHead(404, { 'content-type': 'application/json' });
          res.end('{}');
          return;
        }
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(
          JSON.stringify({
            data: [{ id: 'gpt-6.3-astra' }, { id: 'gpt-6.2-sol' }],
          }),
        );
        return;
      }

      if (url === '/api/tags' && req.method === 'GET') {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(
          JSON.stringify({
            models: [{ name: 'qwen4:35b-a3b' }, { name: 'glm-5.4:latest' }],
          }),
        );
        return;
      }

      if (url === '/oai/v1/chat/completions' && req.method === 'POST') {
        const body = await readJsonBody(req);
        seenOpenAiBodies.push(body);
        if (body.model === 'gpt-6.3-astra' && body.max_tokens !== undefined) {
          res.writeHead(400, { 'content-type': 'application/json' });
          res.end(
            JSON.stringify({
              error: {
                message:
                  "Unsupported parameter: 'max_tokens' is not supported with this model. Use 'max_completion_tokens' instead.",
              },
            }),
          );
          return;
        }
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

    // 1. Anthropic 2-stage probe (`/v1/models` + `/v1/messages` 1-token test)
    const antOk = await probeProviderConnection({
      providerId: 'anthropic',
      baseUrl: `${origin}/ant/v1`,
      apiKey: 'test-ant-key',
      model: 'claude-sonnet-5-5',
    });
    assert.equal(antOk.ok, true);
    assert.equal(antOk.stage, 'inference');
    assert.equal(antOk.verifiedModel, 'claude-sonnet-5-5');
    assert.deepEqual(antOk.models, ['claude-sonnet-5-5', 'claude-haiku-5-5']);

    // Stage 1 succeeds (`/models`), Stage 2 fails (`nonexistent-claude` -> 404)
    const antInvalidModel = await probeProviderConnection({
      providerId: 'anthropic',
      baseUrl: `${origin}/ant/v1`,
      apiKey: 'test-ant-key',
      model: 'nonexistent-claude',
    });
    assert.equal(antInvalidModel.ok, false);
    assert.equal(antInvalidModel.stage, 'inference');
    assert.match(antInvalidModel.error ?? '', /nonexistent-claude/);
    assert.deepEqual(antInvalidModel.models, ['claude-sonnet-5-5', 'claude-haiku-5-5']);

    // Custom Anthropic-protocol relay (`custom:hk-relay`, `protocol: 'anthropic-messages'`) when `/models` returns 404
    anthropicModels404 = true;
    const relayOk = await probeProviderConnection({
      providerId: 'custom:hk-relay',
      protocol: 'anthropic-messages',
      baseUrl: `${origin}/ant/v1`,
      apiKey: 'test-relay-key',
      model: 'claude-sonnet-5-5',
    });
    assert.equal(relayOk.ok, true);
    assert.equal(relayOk.stage, 'inference');
    assert.equal(relayOk.verifiedModel, 'claude-sonnet-5-5');
    assert.equal(relayOk.models.includes('claude-sonnet-5-5'), true);

    // 2. Gemini 2-stage probe (`/v1beta/models` + `:generateContent`)
    const gemOk = await probeProviderConnection({
      providerId: 'gemini',
      baseUrl: `${origin}/gemini/v1beta`,
      apiKey: 'test-gem-key',
      model: 'gemini-4-carbon',
    });
    assert.equal(gemOk.ok, true);
    assert.equal(gemOk.stage, 'inference');
    assert.equal(gemOk.verifiedModel, 'gemini-4-carbon');
    assert.deepEqual(gemOk.models, ['gemini-4-carbon']);

    // 3. OpenRouter live model discovery works WITHOUT an API key!
    const openRouterModels = await fetchProviderModels({
      providerId: 'openrouter',
      baseUrl: `${origin}/openrouter/v1`,
    });
    assert.equal(openRouterModels.ok, true);
    assert.equal(openRouterModels.source, 'live');
    assert.equal(openRouterModels.modelInfos[0]?.contextWindow, 1_000_000);
    assert.equal(openRouterModels.modelInfos[0]?.vision, true);
    assert.equal(openRouterModels.modelInfos[0]?.reasoning, true);

    // 4. OpenAI 2-stage probe automatically retries with `max_completion_tokens: 16` when reasoning model rejects `max_tokens`!
    const oaiOk = await probeProviderConnection({
      providerId: 'openai',
      baseUrl: `${origin}/oai/v1`,
      apiKey: 'test-oai-key',
      model: 'gpt-6.3-astra',
    });
    assert.equal(oaiOk.ok, true);
    assert.equal(oaiOk.stage, 'inference');
    assert.equal(oaiOk.verifiedModel, 'gpt-6.3-astra');
    assert.equal(
      seenOpenAiBodies.some((b) => b.max_completion_tokens === 16 && b.max_tokens === undefined),
      true,
    );

    // 5. Ollama falls back to `/api/tags` when `/v1/models` returns 404, then verifies `/chat/completions`
    ollamaV1Models404 = true;
    const ollamaTags = await fetchProviderModels({
      providerId: 'ollama',
      baseUrl: `${origin}/oai/v1`,
    });
    assert.equal(ollamaTags.ok, true);
    assert.deepEqual(ollamaTags.models, ['qwen4:35b-a3b', 'glm-5.4:latest']);

    const ollamaProbe = await probeProviderConnection({
      providerId: 'ollama',
      baseUrl: `${origin}/oai/v1`,
      model: 'qwen4:35b-a3b',
    });
    assert.equal(ollamaProbe.ok, true);
    assert.equal(ollamaProbe.stage, 'inference');
    assert.equal(ollamaProbe.models.includes('qwen4:35b-a3b'), true);

    // 6. AI Gateway keyless model discovery + 2-stage connection test
    const mockGatewayFetch = async (input: string) => {
      if (input.includes('/coding-agent/v1/models')) {
        return new Response(
          JSON.stringify({
            data: [
              {
                id: 'anthropic/claude-sonnet-5.5',
                type: 'language',
                context_window: 1_000_000,
                tags: ['reasoning', 'vision'],
              },
              {
                id: 'openai/gpt-6.3-astra',
                type: 'language',
                context_window: 1_050_000,
                tags: ['reasoning', 'vision'],
              },
            ],
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }
      return new Response(
        JSON.stringify({
          id: 'gw_cmpl_1',
          choices: [{ index: 0, message: { role: 'assistant', content: 'ok' } }],
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      );
    };

    const gwModels = await fetchProviderModels({
      providerId: 'gateway',
      fetchImpl: mockGatewayFetch,
    });
    assert.equal(gwModels.ok, true);
    assert.equal(gwModels.models.includes('anthropic/claude-sonnet-5.5'), true);

    const gwOk = await probeProviderConnection({
      providerId: 'gateway',
      apiKey: 'test-gw-key',
      model: 'anthropic/claude-sonnet-5.5',
      fetchImpl: mockGatewayFetch,
    });
    assert.equal(gwOk.ok, true);
    assert.equal(gwOk.stage, 'inference');
    assert.equal(gwOk.verifiedModel, 'anthropic/claude-sonnet-5.5');

    // Non-blocking external catalog sync tolerates offline failures gracefully
    const offlineSync = await syncExternalModelCatalog({
      force: true,
      timeoutMs: 600,
      fetchImpl: async () => {
        throw new Error('offline network');
      },
    });
    assert.equal(offlineSync, null);
  });

  it('manages ChatGPT PKCE, Grok Device sign-in, OAuth token refresh probe, and disconnect', async () => {
    const saved = new Map<string, ManagedOAuthCredentials>();
    let grokPollAttempts = 0;

    const freshChatgptJwt = makeUnsignedJwt({
      'https://api.openai.com/auth': { chatgpt_account_id: 'acct_chatgpt_42' },
      exp: Math.floor((Date.now() + 3600_000) / 1000),
    });

    const mockOAuthFetch = async (input: string, init?: RequestInit): Promise<Response> => {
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
    assert.equal(probeRefreshed.stage, 'oauth');
    assert.equal(probeRefreshed.refreshedCredentials?.refreshToken, 'rt_chatgpt_rotated');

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

  it('maps both TimeoutError and AbortError to timeout messages in fetchProviderModels and probeProviderConnection', async () => {
    const makeTimeoutError = () =>
      new DOMException('The operation was aborted due to timeout', 'TimeoutError');
    const makeAbortError = () =>
      Object.assign(new Error('This operation was aborted'), { name: 'AbortError' });

    for (const [label, createErr] of [
      ['TimeoutError', makeTimeoutError],
      ['AbortError', makeAbortError],
    ] as const) {
      const rejectFetch = (async () => {
        throw createErr();
      }) as typeof fetch;

      const modelsRes = await fetchProviderModels({
        providerId: 'openai',
        apiKey: 'sk-test-timeout-key',
        baseUrl: 'https://api.openai.com/v1',
        fetchImpl: rejectFetch,
      });
      assert.equal(modelsRes.ok, false, `fetchProviderModels should fail on ${label}`);
      assert.equal(
        modelsRes.error,
        'Model discovery timed out. Check your network or proxy configuration.',
      );

      const probeRes = await probeProviderConnection({
        providerId: 'openai',
        apiKey: 'sk-test-timeout-key',
        baseUrl: 'https://api.openai.com/v1',
        fetchImpl: rejectFetch,
      });
      assert.equal(probeRes.ok, false, `probeProviderConnection should fail on ${label}`);
      assert.equal(
        probeRes.error,
        'Connection timed out. Check your network or proxy configuration.',
      );
    }

    // Verify gateway probe shares a single AbortSignal across stage 1 and stage 2 fetches
    const gatewaySignals: Array<AbortSignal | null | undefined> = [];
    const gatewayFetch = (async (input: string | URL | Request, init?: RequestInit) => {
      gatewaySignals.push(init?.signal);
      const url = String(input);
      if (url.includes('/models')) {
        return new Response(JSON.stringify({ data: [{ id: 'anthropic/claude-sonnet-5.5' }] }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      }
      return new Response(JSON.stringify({ choices: [{ message: { content: 'ok' } }] }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    }) as typeof fetch;

    const gwRes = await probeProviderConnection({
      providerId: 'gateway',
      apiKey: 'vck_test_key',
      model: 'anthropic/claude-sonnet-5.5',
      fetchImpl: gatewayFetch,
    });
    assert.equal(gwRes.ok, true);
    assert.equal(gatewaySignals.length, 2);
    assert.ok(gatewaySignals[0], 'stage 1 gateway fetch must receive a timeout signal');
    assert.equal(
      gatewaySignals[0],
      gatewaySignals[1],
      'gateway probe must share one AbortSignal across both stages',
    );
  });
});
